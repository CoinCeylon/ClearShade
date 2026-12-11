/*
 * A title that is issued, and if asked for pledged to Bank A's one-time key, on the chain in
 * memory, with the importer's own wallet linked and funded: where the tests of a title's later
 * life start.
 *
 * Every transaction is built by the real builders and applied to the fake chain; the lender and
 * the wallet are fixed test keys that really sign. What the indexer (#33) would write when a
 * transaction lands is written here by hand, because no worker runs in these tests.
 */
import { enterpriseKeyAddress } from "@clearshade/cardano";
import { decodeTitleDatum, fromCbor } from "@clearshade/cardano/codecs";
import { expect } from "vitest";

import { contracts, payerWallet, warmUpBuilders } from "../../../../packages/cardano/test/chain-fixture.js";
import { createPlatformClient } from "../../../bank-node/src/platform/client.js";
import { signedTransactionIds, submitTransaction } from "../../src/transactions/service.js";
import { bodyHashOf } from "../../src/transactions/tx-bytes.js";
import { bearer, call, EMAIL, freshAddress, signIn } from "../auth/harness.js";
import {
  ISSUE_DATA,
  LENDER_KEY,
  multipartBody,
  TEST_PDF,
  titleWorld,
  WALLET_KEY,
  witnessSet,
  type TestKey,
  type World,
} from "./harness.js";

export const WEEK = 7 * 24 * 60 * 60 * 1000;
export const DAY = 24 * 60 * 60 * 1000;
export const REPORT_HASH = "4e".repeat(32);

export type PledgedScene = Awaited<ReturnType<typeof pledgedScene>>;
export type IssuedScene = Awaited<ReturnType<typeof issuedScene>>;

/** The scene with the title pledged to Bank A's one-time key. */
export async function pledgedScene(url: string, options: Parameters<typeof titleWorld>[1] = {}) {
  const scene = await issuedScene(url, options);
  const { enforceableAfter } = await scene.pledge();
  return { ...scene, enforceableAfter };
}

/** The scene with the title issued to the exporter and Active. */
export async function issuedScene(url: string, options: Parameters<typeof titleWorld>[1] = {}) {
  const world: World = await titleWorld(url, options);
  await warmUpBuilders();
  const carrier = await signIn(world.app, EMAIL.carrier);
  const exporter = await signIn(world.app, EMAIL.exporter);
  const importer = await signIn(world.app, EMAIL.importer);
  const admin = world.seeded.database.admin;
  let key = 0;
  let height = 0;

  const idempotency = () => ({ "idempotency-key": `scene-${(key += 1)}-xxxxxxxxxxxx` });
  const bankA = () => bearer(world.seeded.keys["bank-a/bank-node"]);
  const bankB = () => bearer(world.seeded.keys["bank-b/bank-node"]);
  const post = (headers: Record<string, string>, path: string, payload: object = {}) =>
    call(world.app, { method: "POST", url: path, headers: { ...headers, ...idempotency() }, payload });
  const get = (headers: Record<string, string>, path: string) =>
    call(world.app, { method: "GET", url: path, headers });

  /** The worker's `tx-submit`, with a node that takes everything and lets it land. */
  const submitAll = async (): Promise<string[]> => {
    const landed: string[] = [];
    for (const id of await signedTransactionIds(world.seeded.db))
      await submitTransaction(
        {
          db: world.seeded.db,
          submitTx: (cbor) => {
            world.land(cbor);
            landed.push(cbor);
            return Promise.resolve(bodyHashOf(cbor));
          },
          tipSlot: () => world.chain.tipSlot(),
          isOutage: () => false,
          now: () => world.now(),
        },
        id,
      );
    return landed;
  };

  // The importer's own wallet, linked to its organisation, with ADA, tUSD-D and a collateral output.
  await admin.query(
    "insert into organisation_wallets (organisation_id, key_hash, address, linked_by_user) values ($1, $2, $3, $4)",
    [
      world.org["demo-imports-hamburg"],
      WALLET_KEY.keyHash,
      enterpriseKeyAddress(WALLET_KEY.keyHash),
      world.user[EMAIL.importer],
    ],
  );
  const wallet = payerWallet(WALLET_KEY.keyHash, 60_000n);
  world.chain.utxos.push(...wallet.utxos, wallet.collateral);

  // A title, issued and landed.
  const body = multipartBody(
    { ...ISSUE_DATA, holderOrganisationId: world.org["demo-tea-exports"] },
    TEST_PDF,
  );
  const issued = await call(world.app, {
    method: "POST",
    url: "/v1/titles",
    headers: { ...carrier.headers, "content-type": body.contentType, ...idempotency() },
    payload: body.payload,
  });
  expect(issued.statusCode, issued.body).toBe(202);
  const titleId = issued.json<{ titleId: string }>().titleId;

  /** What the indexer writes when it sees a transaction of the title. */
  const indexed = async (kind: string, txCbor: string | undefined, status: string, holder?: string) => {
    const txHash = bodyHashOf(txCbor ?? "");
    await admin.query(
      "insert into title_events (title_id, kind, tx_hash, block_height, tx_index) values ($1, $2::title_event_kind, $3, $4, 0)",
      [titleId, kind, txHash, (height += 1)],
    );
    await admin.query("update titles set status = $2::title_status where title_id = $1", [titleId, status]);
    if (holder !== undefined)
      await admin.query("update titles set holder_key_hash = $2 where title_id = $1", [titleId, holder]);
    await admin.query("update transactions set status = 'confirmed' where tx_hash = $1", [txHash]);
  };
  /** Sends everything that is signed, and records the one transaction that landed. */
  const landAs = async (kind: string, status: string, holder?: string): Promise<string> => {
    const landed = await submitAll();
    expect(landed).toHaveLength(1);
    await indexed(kind, landed[0], status, holder);
    return landed[0] ?? "";
  };
  await landAs("issued", "active");

  const titleOutput = () =>
    world.chain.utxos.find((item) =>
      item.output.amount.some((held) => held.unit === `${contracts.title.policyId}${titleId}`),
    );
  /** Whether the title token still exists on the chain: false once it has been burnt. */
  const titleExists = () => titleOutput() !== undefined;
  const titleOnChain = () => decodeTitleDatum(fromCbor(titleOutput()?.output.plutusData ?? ""));

  /** A lender's witness for a transaction the platform built, posted as its node would. */
  const lenderSigns = async (pending: { id: string; txHash?: string }, signer: TestKey = LENDER_KEY) =>
    post(bankA(), `/v1/transactions/${pending.id}/witnesses`, {
      witness: witnessSet([signer.witness(pending.txHash ?? "")]),
    });

  /** Bank A pledges the title to its one-time key, through the platform: request, Pledge, witness, landed. */
  const pledge = async (): Promise<{ enforceableAfter: number }> => {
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
    await admin.query(
      "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open')",
      [titleId, world.org["demo-tea-exports"], world.org["bank-a"], check.rows[0]?.id],
    );
    const enforceableAfter = Math.ceil((world.now().getTime() + WEEK) / WEEK) * WEEK;
    const built = await post(bankA(), `/v1/titles/${titleId}/pledge-transactions`, {
      lender: LENDER_KEY.keyHash,
      claimCommitment: "c1".repeat(32),
      reportHash: REPORT_HASH,
      enforceableAfter,
    });
    expect(built.statusCode, built.body).toBe(201);
    const witnessed = await lenderSigns(built.json<{ id: string; txHash: string }>());
    expect(witnessed.statusCode, witnessed.body).toBe(200);
    await landAs("pledged", "pledged");
    // What #33 does when it indexes a pledge linked to a request.
    await admin.query("update financing_requests set status = 'pledged' where title_id = $1", [titleId]);
    return { enforceableAfter };
  };
  /** The bank node's own client (apps/bank-node), talking to this API in memory. */
  const nodeClient = (apiKey: string | undefined) =>
    createPlatformClient({
      baseUrl: "http://platform.test",
      apiKey: apiKey ?? "",
      attempts: 1,
      fetch: async (target, init) => {
        const at = new URL(target);
        const response = await world.app.inject({
          method: init.method === "POST" ? "POST" : "GET",
          url: `${at.pathname}${at.search}`,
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

  return {
    world,
    carrier,
    exporter,
    importer,
    titleId,
    bankA,
    bankB,
    post,
    get,
    submitAll,
    indexed,
    landAs,
    titleOnChain,
    titleExists,
    lenderSigns,
    pledge,
    nodeClient,
  };
}
