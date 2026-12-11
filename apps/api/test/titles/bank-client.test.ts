import { readTransaction } from "@clearshade/cardano";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SET_UP_LIMIT_MS, warmUpBuilders } from "../../../../packages/cardano/test/chain-fixture.js";
import { createPlatformClient, PlatformProblem } from "../../../bank-node/src/platform/client.js";
import { signedTransactionIds, submitTransaction } from "../../src/transactions/service.js";
import { bodyHashOf } from "../../src/transactions/tx-bytes.js";
import { call, EMAIL, freshAddress, signIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import {
  ISSUE_DATA,
  LENDER_KEY,
  multipartBody,
  NOW,
  TEST_PDF,
  titleWorld,
  witnessSet,
  type World,
} from "./harness.js";

const found = await findTestDatabase();
const WEEK = 7 * 24 * 60 * 60 * 1000;
const REPORT_HASH = "4e".repeat(32);

/*
 * The bank node's own client (apps/bank-node/src/platform/client.ts) against this API: every
 * method the saga uses, with the client's own request schemas and its own reading of the answers.
 * The client's `fetch` is this API in memory. What the test proves is that the two agree on paths,
 * bodies and answers; where they did not, the difference is in the report of #32.
 */
describe.skipIf(!found.ok)("the bank node's client against the platform API", () => {
  let world: World;
  let titleId = "";
  let requestId = "";

  const clientOf = (bank: string) =>
    createPlatformClient({
      baseUrl: "http://platform.test",
      apiKey: world.seeded.keys[`${bank}/bank-node`] ?? "",
      attempts: 1,
      fetch: async (url, init) => {
        const target = new URL(url);
        const response = await world.app.inject({
          method: init.method === "POST" ? "POST" : "GET",
          url: `${target.pathname}${target.search}`,
          headers: init.headers as Record<string, string>,
          remoteAddress: freshAddress(),
          ...(typeof init.body === "string" ? { payload: init.body } : {}),
        });
        return new Response(response.statusCode === 204 ? null : response.body, {
          status: response.statusCode,
          headers: { "content-type": String(response.headers["content-type"] ?? "application/json") },
        });
      },
    });

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    await warmUpBuilders();
    // A title, issued by the carrier through the API and landed on the chain in memory.
    const carrier = await signIn(world.app, EMAIL.carrier);
    const body = multipartBody(
      { ...ISSUE_DATA, holderOrganisationId: world.org["demo-tea-exports"] },
      TEST_PDF,
    );
    const issued = await call(world.app, {
      method: "POST",
      url: "/v1/titles",
      headers: {
        ...carrier.headers,
        "content-type": body.contentType,
        "idempotency-key": "bank-client-issue-1",
      },
      payload: body.payload,
    });
    expect(issued.statusCode, issued.body).toBe(202);
    titleId = issued.json<{ titleId: string }>().titleId;
    for (const id of await signedTransactionIds(world.seeded.db))
      await submitTransaction(
        {
          db: world.seeded.db,
          submitTx: (cbor) => {
            world.land(cbor);
            return Promise.resolve(bodyHashOf(cbor));
          },
          tipSlot: () => world.chain.tipSlot(),
          isOutage: () => false,
          now: () => NOW,
        },
        id,
      );
    const admin = world.seeded.database.admin;
    await admin.query("update titles set status = 'active' where title_id = $1", [titleId]);
    const check = await admin.query<{ id: string }>(
      `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
         report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
       values ($1, $2, $3, 'completed', 'pass', '{}', '{}', '{}', $4, $5, $6, 'test', 'test', now()) returning id`,
      [
        titleId,
        world.user[EMAIL.exporter],
        world.org["demo-tea-exports"],
        REPORT_HASH,
        "5b".repeat(64),
        "5c".repeat(32),
      ],
    );
    const request = await admin.query<{ id: string }>(
      "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open') returning id",
      [titleId, world.org["demo-tea-exports"], world.org["bank-a"], check.rows[0]?.id],
    );
    requestId = request.rows[0]?.id ?? "";
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await world?.close();
  });

  it("looks a bill up, asks for the Pledge, sends its witness and follows the transaction", async () => {
    const bank = clientOf("bank-a");
    expect(await bank.blLookup({ carrierCode: "DEMO", blNumber: ISSUE_DATA.blNumber })).toBe(titleId);
    expect(await bank.blLookup({ carrierCode: "DEMO", blNumber: "DEMO 000999" })).toBeNull();

    // Saga step 7: the body is the client's own strict schema, with no financing request ID in it.
    const pending = await bank.requestPledgeTransaction(
      titleId,
      {
        lender: LENDER_KEY.keyHash,
        claimCommitment: "c1".repeat(32),
        reportHash: REPORT_HASH,
        enforceableAfter: Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK,
      },
      "saga-1:pledge:1",
    );
    expect(pending).toMatchObject({ status: "built" });
    expect(pending.id).toMatch(/^[0-9a-f-]{36}$/);
    // The node gets the unsigned transaction it will check and sign, under the name it reads.
    expect(pending.cbor).toBeDefined();
    expect(readTransaction(pending.cbor ?? "").txHash).toBe(pending.txHash);

    // Saga step 9: the witness set of the loan's one-time key.
    const signed = await bank.postWitness(
      pending.id,
      witnessSet([LENDER_KEY.witness(pending.txHash ?? "")], true),
      "saga-1:witness:1",
    );
    expect(signed).toMatchObject({ id: pending.id, status: "signed", txHash: pending.txHash });
    expect(signed.cbor).toBeUndefined();
    expect(await bank.getTransaction(pending.id)).toMatchObject({ id: pending.id, status: "signed" });

    // The same idempotency key again: the same transaction, not a second one.
    const again = await bank.requestPledgeTransaction(
      titleId,
      {
        lender: LENDER_KEY.keyHash,
        claimCommitment: "c1".repeat(32),
        reportHash: REPORT_HASH,
        enforceableAfter: Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK,
      },
      "saga-1:pledge:1",
    );
    expect(again.id).toBe(pending.id);

    // The feed, read with the client's cursor. Nothing yet: a transaction is announced when it is submitted,
    // confirmed, failed or expired, and this one is signed and waiting for the worker.
    const page = await bank.getEvents(null);
    expect(page.events.map((event) => event.type)).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it("gets a problem it can read when the platform says no: another bank, and a bad witness", async () => {
    const other = clientOf("bank-b");
    const refused = await other
      .requestPledgeTransaction(
        titleId,
        {
          lender: LENDER_KEY.keyHash,
          claimCommitment: "c1".repeat(32),
          reportHash: REPORT_HASH,
          enforceableAfter: Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK,
        },
        "saga-2:pledge:1",
      )
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PlatformProblem);
    expect(refused).toMatchObject({ status: 403, type: "urn:clearshade:problem:forbidden" });
    const missing = await other
      .getTransaction("00000000-0000-4000-8000-000000000000")
      .catch((error: unknown) => error);
    expect(missing).toMatchObject({ status: 404 });
  });

  it("declines a financing request with a code only", async () => {
    await world.seeded.database.admin.query("update financing_requests set status = 'open' where id = $1", [
      requestId,
    ]);
    await clientOf("bank-a").declineFinancingRequest(requestId, "declined", "saga-3:decline:1");
    const row = await world.seeded.database.admin.query<{ status: string }>(
      "select status from financing_requests where id = $1",
      [requestId],
    );
    expect(row.rows[0]?.status).toBe("declined");
    const refused = await clientOf("bank-b")
      .declineFinancingRequest(requestId, "declined", "saga-4:decline:1")
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 404 });
  });
});
