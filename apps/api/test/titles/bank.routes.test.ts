import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { auditRows, bearer, call, EMAIL, signIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { titleWorld, type World } from "./harness.js";

const found = await findTestDatabase();
const TITLE = "a7".repeat(32);
const ISSUING = "a8".repeat(32);

/*
 * The two things a bank's node asks besides the Pledge, with the paths and bodies its client sends
 * (apps/bank-node/src/platform/client.ts): the bill lookup and the decline.
 */
describe.skipIf(!found.ok)("what a bank's node asks", () => {
  let world: World;
  let key = 0;
  let requestToA = "";
  let requestToB = "";

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    const admin = world.seeded.database.admin;
    await admin.query(
      `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
       values ($1, $2, $3, $4, 'active', 'DEMO 000123', 'DEMO', 'DEM123', '{}', $5, $5, $5),
              ($6, $2, $3, $4, 'issuing', 'DEMO 000124', 'DEMO', 'DEM124', '{}', $5, $5, $5)`,
      [TITLE, world.org["demo-ocean-line"], world.carrierKey, world.holderKey, "5a".repeat(32), ISSUING],
    );
    const check = await admin.query<{ id: string }>(
      `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
         report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
       values ($1, $2, $3, 'completed', 'pass', '{}', '{}', '{}', $4, $5, $6, 'test', 'test', now()) returning id`,
      [
        TITLE,
        world.user[EMAIL.exporter],
        world.org["demo-tea-exports"],
        "4e".repeat(32),
        "5b".repeat(64),
        "5c".repeat(32),
      ],
    );
    const request = async (bank: string) =>
      (
        await admin.query<{ id: string }>(
          "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open') returning id",
          [TITLE, world.org["demo-tea-exports"], world.org[bank], check.rows[0]?.id],
        )
      ).rows[0]?.id ?? "";
    requestToA = await request("bank-a");
    requestToB = await request("bank-b");
  }, 60_000);
  afterAll(async () => {
    await world?.close();
  });

  const bankA = () => bearer(world.seeded.keys["bank-a/bank-node"]);
  const bankB = () => bearer(world.seeded.keys["bank-b/bank-node"]);
  const idempotency = () => ({ "idempotency-key": `bank-test-${(key += 1)}-xxxxxxxx` });

  describe("GET /v1/bl-lookup", () => {
    const lookup = (headers: Record<string, string>, query: string) =>
      call(world.app, { method: "GET", url: `/v1/bl-lookup?${query}`, headers });

    it("answers the title's ID for a bill however it is written, and null when there is none", async () => {
      for (const blNumber of ["DEMO 000123", "demo-123", "DEMO123"]) {
        const response = await lookup(bankA(), `carrierCode=DEMO&blNumber=${encodeURIComponent(blNumber)}`);
        expect(response.statusCode, response.body).toBe(200);
        // The ID and nothing else: no holder, no status, no salt.
        expect(response.json()).toEqual({ titleId: TITLE });
      }
      expect((await lookup(bankA(), "carrierCode=DEMO&blNumber=DEMO%20000999")).json()).toEqual({
        titleId: null,
      });
      expect((await lookup(bankA(), "carrierCode=OTHR&blNumber=DEMO%20000123")).json()).toEqual({
        titleId: null,
      });
      // A title whose Issue has not landed is not a title yet.
      expect((await lookup(bankB(), "carrierCode=DEMO&blNumber=DEMO%20000124")).json()).toEqual({
        titleId: null,
      });
    });

    it("is for bank nodes only, and refuses a query it cannot read", async () => {
      const exporter = await signIn(world.app, EMAIL.exporter);
      expectProblem(
        await lookup({ cookie: exporter.cookie }, "carrierCode=DEMO&blNumber=DEMO123"),
        403,
        "forbidden",
      );
      expectProblem(await lookup({}, "carrierCode=DEMO&blNumber=DEMO123"), 401, "unauthenticated");
      expectProblem(await lookup(bankA(), "carrierCode=demo&blNumber=DEMO123"), 400, "validation-error");
      expectProblem(await lookup(bankA(), "carrierCode=DEMO"), 400, "validation-error");
      expectProblem(
        await lookup(bankA(), "carrierCode=DEMO&blNumber=DEMO123&holder=1"),
        400,
        "validation-error",
      );
    });
  });

  describe("POST /v1/financing-requests/{id}/decline", () => {
    const decline = (
      headers: Record<string, string>,
      id: string,
      payload: object = { reasonCode: "declined" },
    ) =>
      call(world.app, {
        method: "POST",
        url: `/v1/financing-requests/${id}/decline`,
        headers: { ...headers, ...idempotency() },
        payload,
      });
    const status = async (id: string) =>
      (
        await world.seeded.database.admin.query<{ status: string }>(
          "select status from financing_requests where id = $1",
          [id],
        )
      ).rows[0]?.status;

    it("lets only the addressed bank decline, and tells no other bank that the request exists", async () => {
      const before = (await auditRows(world.seeded)).length;
      expectProblem(await decline(bankB(), requestToA), 404, "not-found");
      expectProblem(await decline(bankA(), "00000000-0000-4000-8000-000000000000"), 404, "not-found");
      expect(await status(requestToA)).toBe("open");
      expect((await auditRows(world.seeded)).slice(before)).toMatchObject([
        { action: "financing-request.decline", outcome: "denied", organisation_id: world.org["bank-b"] },
        { action: "financing-request.decline", outcome: "denied", organisation_id: world.org["bank-a"] },
      ]);
    });

    it("declines with a code only, tells the exporter, and answers the same when asked again", async () => {
      expectProblem(await decline(bankA(), requestToA, { reasonCode: "too risky" }), 400, "validation-error");
      expectProblem(
        await decline(bankA(), requestToA, { reasonCode: "declined", note: "words" }),
        400,
        "validation-error",
      );
      expectProblem(
        await decline(bankA(), requestToA, { reasonCode: "declined", amount: 5 }),
        400,
        "validation-error",
      );

      const response = await decline(bankA(), requestToA, { reasonCode: "already_financed" });
      expect(response.statusCode, response.body).toBe(204);
      expect(await status(requestToA)).toBe("declined");
      expect(await status(requestToB)).toBe("open");
      const events = await world.seeded.database.admin.query<{
        audience_org_id: string;
        type: string;
        data: unknown;
      }>("select audience_org_id, type, data from events where type like 'financing_request.%'");
      // To the exporter, with the code. No bank is named, and no other bank hears of it.
      expect(events.rows).toEqual([
        {
          audience_org_id: world.org["demo-tea-exports"],
          type: "financing_request.declined",
          data: { financingRequestId: requestToA, reasonCode: "already_financed" },
        },
      ]);
      // Asked again: the same answer, and the exporter is not told twice.
      expect((await decline(bankA(), requestToA)).statusCode).toBe(204);
      const after = await world.seeded.database.admin.query(
        "select 1 from events where type like 'financing_request.%'",
      );
      expect(after.rowCount).toBe(1);
    });

    it("answers 409 for a request that is no longer open for another reason", async () => {
      await world.seeded.database.admin.query(
        "update financing_requests set status = 'pledged' where id = $1",
        [requestToB],
      );
      expectProblem(await decline(bankB(), requestToB), 409, "conflict");
      expect(await status(requestToB)).toBe("pledged");
    });
  });
});
