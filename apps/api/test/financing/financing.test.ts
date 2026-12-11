import {
  FINANCING_DECLINE_REASONS,
  FinancingRequestShared,
  hex,
  InvoiceFinancingRequestShared,
  sha256,
  SharedReport,
  utf8,
} from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { App } from "../../src/app.js";
import { createDb } from "../../src/db/client.js";
import { markRequestPledged } from "../../src/financing/status.js";
import { auditRows, bearer, call, EMAIL, signIn, type SignedIn } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  BL_NUMBER,
  BL_SALT,
  checkApp,
  checkWorld,
  completedCheck,
  exporter,
  HAND_MADE_REPORT,
  HAND_MADE_SIGNATURE,
  NO_TITLE_ID,
  OTHER_TITLE_ID,
  otherExporter,
  TITLE_ID,
  upload,
  type CheckApp,
  type World,
} from "../checks/harness.js";

/*
 * Financing requests (#43, items 1 to 3), against a real PostgreSQL: who is told what.
 *
 * Every organisation, bill and key here is made up. The report of the check is a few bytes of JSON
 * and its signature is the right length and signs nothing: these tests are about where a request
 * goes, not about the report (apps/worker/test/platform/ai-check.test.ts is).
 */
const found = await findTestDatabase();

/**
 * A financing request as the bank's node reads it from the feed (apps/bank-node, step 1 intake:
 * `FinancingRequestEvent`), built from the same shared schemas the node uses. The node's own schema
 * is not imported: that would pull the bank node, and what it imports, into the API's package.
 */
const AsTheBankNodeReadsIt = z.looseObject({
  id: z.string().min(1),
  type: z.literal("financing_request.received"),
  request: FinancingRequestShared,
  report: SharedReport.optional(),
});

type FeedEvent = { cursor: string; type: string; titleId: string | null; data: Record<string, unknown> };

/** The same object with one member left out. */
const without = (body: Record<string, unknown>, name: string) =>
  Object.fromEntries(Object.entries(body).filter(([key]) => key !== name));

describe.skipIf(!found.ok)("financing requests", () => {
  let world: World;
  let api: CheckApp;
  let app: App;
  let who: SignedIn;
  let checkId: string;
  let keyCount = 0;

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
    checkId = await completedCheck(world, TITLE_ID, world.org["demo-tea-exports"] ?? "");
    api = await checkApp(world);
    app = api.app;
    who = await exporter(app);
  }, 60_000);
  afterEach(async () => {
    // Each test starts with no request, no event and the title active.
    await world.database.admin.query("delete from events");
    await world.database.admin.query("delete from financing_requests");
    await world.database.admin.query("update titles set status = 'active'");
  });
  afterAll(async () => {
    await app?.close();
    await world?.cleanUp();
  }, 60_000);

  const bank = (name: string) => world.org[name] ?? "";
  const asBank = (name: string) => ({ headers: bearer(world.keys[`${name}/bank-node`]) });
  const nextKey = () => `financing-test-${(keyCount += 1)}-0000`;
  const titleBody = (over: Record<string, unknown> = {}) => ({
    instrument: "title",
    titleId: TITLE_ID,
    bankOrganisationId: bank("bank-a"),
    checkId,
    consent: true,
    ...over,
  });
  const post = (body: unknown, as: Pick<SignedIn, "headers"> = who, key: string | null = nextKey()) =>
    call(app, {
      method: "POST",
      url: "/v1/financing-requests",
      headers: { ...as.headers, ...(key === null ? {} : { "idempotency-key": key }) },
      payload: body as object,
    });
  const create = async (body: unknown = titleBody()) => {
    const response = await post(body);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<{ id: string; status: string }>().id;
  };
  const read = (id: string, as: Pick<SignedIn, "headers">) =>
    call(app, { method: "GET", url: `/v1/financing-requests/${id}`, headers: as.headers });
  const decline = (id: string, body: unknown, as: Pick<SignedIn, "headers"> = asBank("bank-a")) =>
    call(app, {
      method: "POST",
      url: `/v1/financing-requests/${id}/decline`,
      headers: { ...as.headers, "idempotency-key": nextKey() },
      payload: body as object,
    });
  const feedOf = async (as: Pick<SignedIn, "headers">): Promise<FeedEvent[]> => {
    const response = await call(app, { method: "GET", url: "/v1/events", headers: as.headers });
    expect(response.statusCode).toBe(200);
    return response.json<{ data: FeedEvent[] }>().data;
  };
  const rows = async () =>
    (await world.database.admin.query<Record<string, unknown>>("select * from financing_requests")).rows;
  /** An invoice the demo exporter uploaded for its title. */
  const uploadInvoice = async (as: SignedIn = who, titleId = TITLE_ID) => {
    const bytes = utf8("%PDF-1.7\n% a fictional invoice of Demo Tea Exporters\n");
    const response = await upload(app, as, titleId, "invoice", bytes);
    expect(response.statusCode, response.body).toBe(201);
    return { ...response.json<{ documentId: string; sha256: string }>(), bytes };
  };
  const invoiceBody = (documentId: string, over: Record<string, unknown> = {}) => ({
    instrument: "invoice",
    bankOrganisationId: bank("bank-b"),
    invoiceDocumentId: documentId,
    carrierCode: "demo",
    blNumber: "cs-dol 000123",
    consent: true,
    ...over,
  });

  describe("POST /v1/financing-requests, against a title", () => {
    it("stores the request with no amount, and tells Bank A and nobody else: the event is what the bank's node reads", async () => {
      const response = await post(titleBody());
      expect(response.statusCode).toBe(201);
      expect(response.headers["cache-control"]).toBe("no-store");
      const { id } = response.json<{ id: string }>();
      expect(response.json()).toEqual({ id, status: "open" });

      expect(await rows()).toMatchObject([
        {
          id,
          instrument: "title",
          title_id: TITLE_ID,
          exporter_org_id: bank("demo-tea-exports"),
          bank_org_id: bank("bank-a"),
          check_id: checkId,
          status: "open",
          decline_reason: null,
          invoice_document_id: null,
          carrier_code: null,
          bl_number: null,
        },
      ]);

      // Bank A's feed: one event, with the request and its signed report.
      const feed = await feedOf(asBank("bank-a"));
      expect(feed.map((event) => event.type)).toEqual(["financing_request.received"]);
      expect(Object.keys(feed[0]?.data ?? {}).sort()).toEqual(["report", "request"]);
      // As the node's client hands it to the node: the cursor is its ID, and the data sits beside it.
      const asRead = AsTheBankNodeReadsIt.parse({
        ...feed[0]?.data,
        id: feed[0]?.cursor,
        type: feed[0]?.type,
      });
      expect(asRead.request).toEqual({
        id,
        titleId: TITLE_ID,
        checkId,
        reportHash: hex(sha256(utf8(HAND_MADE_REPORT))),
        blNumber: BL_NUMBER,
        blSalt: BL_SALT,
        holderKeyHash: world.holderKeyHash,
        createdAt: asRead.request.createdAt,
      });
      expect(asRead.report).toEqual({ canonical: HAND_MADE_REPORT, signature: HAND_MADE_SIGNATURE });

      // Nobody else hears of it: not another bank, not the exporter, not another exporter, not the carrier.
      for (const other of ["bank-b", "bank-c"]) expect(await feedOf(asBank(other)), other).toEqual([]);
      expect(await feedOf(who)).toEqual([]);
      expect(await feedOf(await otherExporter(app))).toEqual([]);
      expect(await feedOf(await signIn(app, EMAIL.carrier))).toEqual([]);
      // The salt is in one event, and that event is Bank A's.
      const withSalt = await world.database.admin.query<{ audience_org_id: string }>(
        "select audience_org_id from events where data::text like '%' || $1 || '%'",
        [BL_SALT],
      );
      expect(withSalt.rows).toEqual([{ audience_org_id: bank("bank-a") }]);

      // The audit row names the request, the title and the bank; never the bill or its salt.
      const audit = (await auditRows(world))
        .filter((row) => row.action === "financing_request.create")
        .at(-1);
      expect(audit).toMatchObject({
        outcome: "success",
        target_type: "financing_request",
        target_id: id,
        details: { instrument: "title", titleId: TITLE_ID, bankOrganisationId: bank("bank-a") },
      });
    });

    it("needs consent, and takes no amount, tenor, rate or client", async () => {
      for (const [, body] of [
        ["no consent", without(titleBody(), "consent")],
        ["consent false", titleBody({ consent: false })],
        ["consent as text", titleBody({ consent: "true" })],
        ["an amount", titleBody({ amount: "35000" })],
        ["a loan amount", titleBody({ loanAmount: 35000 })],
        ["a tenor", titleBody({ tenorDays: 90 })],
        ["a rate", titleBody({ rate: "7.5" })],
        ["a client", titleBody({ clientRef: "C-1" })],
        ["no instrument", without(titleBody(), "instrument")],
        ["another instrument", titleBody({ instrument: "loan" })],
        ["a bill number on a title request", titleBody({ blNumber: BL_NUMBER })],
      ] as const)
        expectProblem(await post(body), 400, "validation-error");
      expect(await rows(), "nothing was stored").toEqual([]);
      expect(await feedOf(asBank("bank-a"))).toEqual([]);
    });

    it("needs an Idempotency-Key; the same key sends one request and one event", async () => {
      expectProblem(await post(titleBody(), who, null), 400, "idempotency-key-required");
      const first = await post(titleBody(), who, "the-same-financing-key-01");
      const again = await post(titleBody(), who, "the-same-financing-key-01");
      expect(first.statusCode).toBe(201);
      expect(again.statusCode).toBe(201);
      expect(again.json()).toEqual(first.json());
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect(await rows()).toHaveLength(1);
      expect(await feedOf(asBank("bank-a"))).toHaveLength(1);
      // A second request to the same bank for the same title, while the first is open, is refused.
      expectProblem(await post(titleBody()), 409, "conflict");
      // Another bank can be asked for the same title.
      await create(titleBody({ bankOrganisationId: bank("bank-b") }));
      expect(await feedOf(asBank("bank-b"))).toHaveLength(1);
      expect(await feedOf(asBank("bank-a"))).toHaveLength(1);
    });

    it("is for the exporter that holds the title: everyone else gets 401, 403 or the 404 of a title that does not exist", async () => {
      expectProblem(await post(titleBody(), { headers: {} }), 401, "unauthenticated");
      for (const email of [EMAIL.carrier, EMAIL.importer, EMAIL.admin])
        expectProblem(await post(titleBody(), await signIn(app, email)), 403, "forbidden");
      expectProblem(await post(titleBody(), asBank("bank-a")), 403, "forbidden");

      const answers = [
        await post(titleBody(), await otherExporter(app)),
        await post(titleBody({ titleId: OTHER_TITLE_ID })),
        await post(titleBody({ titleId: NO_TITLE_ID })),
      ].map((response) => {
        const { title, detail } = expectProblem(response, 404, "not-found");
        return JSON.stringify({ title, detail });
      });
      expect(new Set(answers).size).toBe(1);
      expect(await rows()).toEqual([]);
    });

    it("needs an active title, a completed check of this title, and a member bank with a node", async () => {
      // The title is pledged already (as the indexer read it): it cannot be financed again here.
      await world.database.admin.query("update titles set status = 'pledged' where title_id = $1", [
        TITLE_ID,
      ]);
      expectProblem(await post(titleBody()), 409, "conflict");
      await world.database.admin.query("update titles set status = 'active'");

      // A check that is not this title's, not this organisation's, or does not exist: one answer.
      const elsewhere = await completedCheck(world, OTHER_TITLE_ID, bank("other-exports"));
      const unknown = "5e7e0d1b-00c9-4000-8000-000000000009";
      const checks = [elsewhere, unknown].map(async (id) => {
        const problem = expectProblem(await post(titleBody({ checkId: id })), 400, "validation-error");
        return JSON.stringify(problem.errors);
      });
      expect(new Set(await Promise.all(checks)).size).toBe(1);
      // A check that has no report yet.
      const queued = await world.database.admin.query<{ id: string }>(
        "insert into ai_checks (title_id, requested_by, organisation_id) values ($1, $2, $3) returning id",
        [TITLE_ID, world.exporterUserId, bank("demo-tea-exports")],
      );
      expectProblem(await post(titleBody({ checkId: queued.rows[0]?.id })), 409, "conflict");

      // Not a bank, not an organisation, and a bank whose node has no working key: one answer.
      await world.database.admin.query("update api_keys set revoked_at = now() where organisation_id = $1", [
        bank("bank-c"),
      ]);
      try {
        const banks = [bank("demo-ocean-line"), bank("other-exports"), unknown, bank("bank-c")].map(
          async (id) => {
            const problem = expectProblem(
              await post(titleBody({ bankOrganisationId: id })),
              400,
              "validation-error",
            );
            return JSON.stringify(problem.errors);
          },
        );
        expect(new Set(await Promise.all(banks)).size).toBe(1);
      } finally {
        await world.database.admin.query("update api_keys set revoked_at = null where organisation_id = $1", [
          bank("bank-c"),
        ]);
      }
      expect(await rows()).toEqual([]);
    });
  });

  describe("GET /v1/financing-requests/{id}", () => {
    it("Bank A reads the bill number, its salt and the signed report, and the share is in the audit log; Bank B gets 404", async () => {
      const id = await create();
      const response = await read(id, asBank("bank-a"));
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<{ shared: { request: unknown; carrierCode: string; report: unknown } }>();
      expect(body).toMatchObject({
        id,
        instrument: "title",
        status: "open",
        reasonCode: null,
        titleId: TITLE_ID,
        checkId,
      });
      expect(FinancingRequestShared.parse(body.shared.request)).toMatchObject({
        id,
        blNumber: BL_NUMBER,
        blSalt: BL_SALT,
        holderKeyHash: world.holderKeyHash,
        reportHash: hex(sha256(utf8(HAND_MADE_REPORT))),
      });
      expect(body.shared.carrierCode).toBe("DEMO");
      expect(SharedReport.parse(body.shared.report)).toEqual({
        canonical: HAND_MADE_REPORT,
        signature: HAND_MADE_SIGNATURE,
      });
      // The bank is not told which bank it is by an organisation ID it did not need.
      expect(body).not.toHaveProperty("bankOrganisationId");

      // The share is recorded: who read which request. Never what was in it.
      const shared = (await auditRows(world)).filter((row) => row.action === "financing_request.shared");
      expect(shared.at(-1)).toMatchObject({
        outcome: "success",
        actor_type: "api_key",
        organisation_id: bank("bank-a"),
        target_type: "financing_request",
        target_id: id,
        details: { instrument: "title", titleId: TITLE_ID },
      });
      // A second read is a second row.
      await read(id, asBank("bank-a"));
      expect(
        (await auditRows(world)).filter(
          (row) => row.action === "financing_request.shared" && row.target_id === id,
        ),
      ).toHaveLength(2);

      // Bank B, Bank C: the same 404 as for a request that does not exist, and nothing of the request in it.
      const unknown = "5e7e0d1b-00c9-4000-8000-000000000009";
      const answers = [
        await read(id, asBank("bank-b")),
        await read(id, asBank("bank-c")),
        await read(unknown, asBank("bank-b")),
        await read(unknown, asBank("bank-a")),
        await read(id, await otherExporter(app)),
      ].map((answer) => {
        expect(answer.body).not.toContain(BL_SALT);
        expect(answer.body).not.toContain(BL_NUMBER);
        const { title, detail } = expectProblem(answer, 404, "not-found");
        return JSON.stringify({ title, detail });
      });
      expect(new Set(answers).size).toBe(1);
      // Another bank's attempt is on record.
      expect(
        (await auditRows(world)).filter(
          (row) =>
            row.action === "access.denied" && row.target_id === id && row.organisation_id === bank("bank-b"),
        ),
      ).toHaveLength(1);
    });

    it("the exporter sees its request's status and the bank it chose, and nothing that was shared", async () => {
      const id = await create();
      const response = await read(id, who);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        id,
        instrument: "title",
        status: "open",
        reasonCode: null,
        titleId: TITLE_ID,
        checkId,
        createdAt: response.json<{ createdAt: string }>().createdAt,
        bankOrganisationId: bank("bank-a"),
      });
      // Nobody without a part in it: 401 without credentials, 403 for a role with no business here.
      expectProblem(await read(id, { headers: {} }), 401, "unauthenticated");
      for (const email of [EMAIL.carrier, EMAIL.importer, EMAIL.admin])
        expectProblem(await read(id, await signIn(app, email)), 403, "forbidden");
      expectProblem(await read("not-an-id", who), 400, "validation-error");
    });

    it("neither the bill number nor its salt is in a log line, an audit row or the exporter's feed", async () => {
      const id = await create();
      await read(id, asBank("bank-a"));
      await read(id, asBank("bank-b"));
      await read(id, who);
      const audit = JSON.stringify(await auditRows(world));
      for (const [name, text] of [
        ["logs", api.logs.text],
        ["audit", audit],
        ["the exporter's feed", JSON.stringify(await feedOf(who))],
      ] as const)
        for (const secret of [BL_SALT, BL_NUMBER, "CSD", HAND_MADE_SIGNATURE])
          expect(text, `${name}: ${secret}`).not.toContain(secret);
      // In the database the salt is where it was (the two titles of this test share one) and in
      // Bank A's event, and nowhere new.
      const everything = await dumpEverything(world.database.admin);
      expect(everything.split(BL_SALT).length - 1).toBe(3);
    });
  });

  describe("against an invoice", () => {
    it("tells the chosen bank the bill the invoice belongs to, with no salt, no title and no report", async () => {
      const invoice = await uploadInvoice();
      const id = await create(invoiceBody(invoice.documentId));
      expect(await rows()).toMatchObject([
        {
          id,
          instrument: "invoice",
          title_id: null,
          check_id: null,
          bank_org_id: bank("bank-b"),
          invoice_document_id: invoice.documentId,
          // The carrier's code in upper case; the bill number as the exporter gave it.
          carrier_code: "DEMO",
          bl_number: "cs-dol 000123",
          status: "open",
        },
      ]);

      const feed = await feedOf(asBank("bank-b"));
      expect(feed.map((event) => [event.type, event.titleId])).toEqual([
        ["financing_request.received", null],
      ]);
      expect(Object.keys(feed[0]?.data ?? {})).toEqual(["request"]);
      expect(InvoiceFinancingRequestShared.parse(feed[0]?.data.request)).toEqual({
        id,
        instrument: "invoice",
        carrierCode: "DEMO",
        blNumber: "cs-dol 000123",
        invoice: { documentId: invoice.documentId, sha256: hex(sha256(invoice.bytes)) },
        createdAt: (feed[0]?.data.request as { createdAt: string }).createdAt,
      });
      expect(JSON.stringify(feed)).not.toContain(BL_SALT);
      for (const other of ["bank-a", "bank-c"]) expect(await feedOf(asBank(other)), other).toEqual([]);

      // The bank reads the same; another bank gets 404; the exporter sees the status.
      const asRead = (await read(id, asBank("bank-b"))).json<{ shared: { request: unknown } }>();
      expect(asRead).toMatchObject({
        id,
        instrument: "invoice",
        status: "open",
        titleId: null,
        checkId: null,
      });
      expect(InvoiceFinancingRequestShared.parse(asRead.shared.request).blNumber).toBe("cs-dol 000123");
      expect(asRead.shared).not.toHaveProperty("report");
      expectProblem(await read(id, asBank("bank-a")), 404, "not-found");
      expect((await read(id, who)).json()).toMatchObject({
        instrument: "invoice",
        bankOrganisationId: bank("bank-b"),
      });
    });

    it("takes an invoice the exporter uploaded itself, a carrier code and a bill number, and nothing else", async () => {
      const invoice = await uploadInvoice();
      const packing = await upload(
        app,
        who,
        TITLE_ID,
        "packing_list",
        utf8("%PDF-1.7\n% a fictional packing list\n"),
      );
      const notAnInvoice = packing.json<{ documentId: string }>().documentId;
      // A file that is not an invoice, one that does not exist: one answer.
      for (const documentId of [notAnInvoice, "5e7e0d1b-00c9-4000-8000-000000000009"])
        expectProblem(await post(invoiceBody(documentId)), 400, "validation-error");
      // Another exporter cannot offer this exporter's invoice.
      expectProblem(
        await post(invoiceBody(invoice.documentId), await otherExporter(app)),
        400,
        "validation-error",
      );
      for (const [, body] of [
        ["no consent", invoiceBody(invoice.documentId, { consent: false })],
        ["an amount", invoiceBody(invoice.documentId, { amount: 51500 })],
        ["a title beside the invoice", invoiceBody(invoice.documentId, { titleId: TITLE_ID })],
        ["a carrier code that is not one", invoiceBody(invoice.documentId, { carrierCode: "D" })],
        ["a bill number that is not one", invoiceBody(invoice.documentId, { blNumber: "---" })],
        ["no bill number", invoiceBody(invoice.documentId, { blNumber: undefined })],
      ] as const)
        expectProblem(await post(body), 400, "validation-error");
      expect(await rows()).toEqual([]);
    });
  });

  describe("POST /v1/financing-requests/{id}/decline", () => {
    it("the bank that was asked declines with a code; the exporter is told the code and no words", async () => {
      const id = await create();
      const response = await decline(id, { reasonCode: "already_financed" });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ id, status: "declined", reasonCode: "already_financed" });
      expect(await rows()).toMatchObject([{ id, status: "declined", decline_reason: "already_financed" }]);

      // The exporter: the status on the request, and one event with the request's ID and the code.
      expect((await read(id, who)).json()).toMatchObject({
        status: "declined",
        reasonCode: "already_financed",
      });
      const feed = await feedOf(who);
      expect(feed.map((event) => [event.type, event.titleId, event.data])).toEqual([
        ["financing_request.declined", TITLE_ID, { financingRequestId: id, reasonCode: "already_financed" }],
      ]);
      // The bank no longer reads what was shared for a request it declined.
      const after = (await read(id, asBank("bank-a"))).json<Record<string, unknown>>();
      expect(after).toMatchObject({ status: "declined", reasonCode: "already_financed" });
      expect(after).not.toHaveProperty("shared");

      // Sent again with the same code (another key): the same answer, and the exporter is not told twice.
      expect((await decline(id, { reasonCode: "already_financed" })).statusCode).toBe(200);
      expect(await feedOf(who)).toHaveLength(1);
      // With another code: the request is no longer open.
      expectProblem(await decline(id, { reasonCode: "declined" }), 409, "conflict");
      expect(await rows()).toMatchObject([{ decline_reason: "already_financed" }]);
      const audit = (await auditRows(world)).filter((row) => row.action === "financing_request.decline");
      expect(audit.at(-1)).toMatchObject({ target_id: id, details: { reasonCode: "already_financed" } });
      // The exporter may ask the same bank again once it has declined.
      await create();
    });

    it("takes exactly the three codes the bank's node sends, and never a word of why", async () => {
      expect(FINANCING_DECLINE_REASONS).toEqual(["already_financed", "verification_failed", "declined"]);
      for (const reasonCode of FINANCING_DECLINE_REASONS) {
        const id = await create();
        expect((await decline(id, { reasonCode })).json()).toEqual({ id, status: "declined", reasonCode });
      }
      const id = await create();
      for (const body of [
        { reasonCode: "credit_declined" },
        { reasonCode: "other" },
        { reasonCode: "unverified" },
        { reasonCode: "The client's credit line is exhausted" },
        { reasonCode: "declined", note: "exposure limit" },
        { reasonCode: "declined", amount: 35000 },
        {},
      ])
        expectProblem(await decline(id, body), 400, "validation-error");
      expect((await read(id, who)).json()).toMatchObject({ status: "open", reasonCode: null });
    });

    it("is for the bank the request is addressed to, with its scope and an Idempotency-Key", async () => {
      const id = await create();
      // Another bank: the request does not exist for it.
      expectProblem(await decline(id, { reasonCode: "declined" }, asBank("bank-b")), 404, "not-found");
      expectProblem(
        await decline("5e7e0d1b-00c9-4000-8000-000000000009", { reasonCode: "declined" }),
        404,
        "not-found",
      );
      // Not a bank's node at all.
      expectProblem(await decline(id, { reasonCode: "declined" }, who), 403, "forbidden");
      expectProblem(await decline(id, { reasonCode: "declined" }, { headers: {} }), 401, "unauthenticated");
      const without = await call(app, {
        method: "POST",
        url: `/v1/financing-requests/${id}/decline`,
        headers: asBank("bank-a").headers,
        payload: { reasonCode: "declined" },
      });
      expectProblem(without, 400, "idempotency-key-required");
      expect((await read(id, who)).json()).toMatchObject({ status: "open" });
    });
  });

  describe("GET /v1/financing-requests", () => {
    it("lists each caller's own requests, and keeps the bill number off a bank's list", async () => {
      const titleRequest = await create();
      api.advance(1000);
      const invoice = await uploadInvoice();
      api.advance(1000);
      const invoiceRequest = await create(invoiceBody(invoice.documentId));

      const response = await call(app, {
        method: "GET",
        url: "/v1/financing-requests",
        headers: who.headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<{ items: Record<string, unknown>[] }>();
      expect(body.items.map((item) => item.id)).toEqual([invoiceRequest, titleRequest]);
      expect(body.items[0]).toMatchObject({
        id: invoiceRequest,
        instrument: "invoice",
        status: "open",
        blNumber: "cs-dol 000123",
        bank: { id: bank("bank-b"), name: "Bank B (Colombo)" },
      });
      expect(body.items[0]).not.toHaveProperty("titleId");
      expect(body.items[1]).toMatchObject({
        id: titleRequest,
        instrument: "title",
        titleId: TITLE_ID,
        blNumber: BL_NUMBER,
        bank: { id: bank("bank-a"), name: "Bank A (Colombo)" },
      });
      expect(JSON.stringify(body)).not.toContain(BL_SALT);

      const bankA = await call(app, {
        method: "GET",
        url: "/v1/financing-requests",
        headers: asBank("bank-a").headers,
      });
      expect(bankA.statusCode, bankA.body).toBe(200);
      const aItems = bankA.json<{ items: Record<string, unknown>[] }>().items;
      expect(aItems.map((item) => item.id)).toEqual([titleRequest]);
      expect(aItems[0]).toMatchObject({ instrument: "title", titleId: TITLE_ID, status: "open" });
      expect(aItems[0]).not.toHaveProperty("blNumber");
      expect(aItems[0]).not.toHaveProperty("bank");
      expect(bankA.body).not.toContain(BL_NUMBER);
      expect(bankA.body).not.toContain("cs-dol");

      const bankB = await call(app, {
        method: "GET",
        url: "/v1/financing-requests",
        headers: asBank("bank-b").headers,
      });
      expect(bankB.json<{ items: { id: string }[] }>().items.map((item) => item.id)).toEqual([
        invoiceRequest,
      ]);
      expect(bankB.body).not.toContain("cs-dol");
      expect(bankB.body).not.toContain(BL_NUMBER);

      const other = await otherExporter(app);
      const others = await call(app, {
        method: "GET",
        url: "/v1/financing-requests",
        headers: other.headers,
      });
      expect(others.json()).toEqual({ items: [] });

      const carrier = await signIn(app, EMAIL.carrier);
      expectProblem(
        await call(app, { method: "GET", url: "/v1/financing-requests", headers: carrier.headers }),
        403,
        "forbidden",
      );
    });
  });

  describe("pledged", () => {
    it("an open request becomes pledged when the pledge made for it is recorded; a declined one does not", async () => {
      const db = createDb(world.database.app);
      const open = await create();
      const declined = await create(titleBody({ bankOrganisationId: bank("bank-b") }));
      await decline(declined, { reasonCode: "declined" }, asBank("bank-b"));

      const now = new Date("2026-12-11T10:00:00.000Z");
      expect(await db.transaction((tx) => markRequestPledged(tx, open, now))).toBe(true);
      expect(await db.transaction((tx) => markRequestPledged(tx, open, now))).toBe(false);
      expect(await db.transaction((tx) => markRequestPledged(tx, declined, now))).toBe(false);
      expect((await read(open, who)).json()).toMatchObject({ status: "pledged" });
      // The lender still reads its request; a pledged request cannot be declined.
      expect((await read(open, asBank("bank-a"))).json()).toHaveProperty("shared");
      expectProblem(await decline(open, { reasonCode: "declined" }), 409, "conflict");
    });
  });
});
