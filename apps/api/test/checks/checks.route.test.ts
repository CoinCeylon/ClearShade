import {
  canonicalJson,
  CheckerKeyDocument,
  CheckResponse,
  utf8,
  verifyCheckReport,
  type FinancingRequestRef,
} from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { App } from "../../src/app.js";
import { WHITE_LINE } from "../../../worker/scripts/fixtures/documents.js";
import { RULESET_VERSION } from "../../../worker/src/checks/rules/index.js";
import { CONSISTENT, consistentModel, pdf } from "../../../worker/test/checks/extraction-fixtures.js";
import { SLOW_MACHINE_MS } from "../../../worker/test/checks/slow-machine.js";
import { auditRows, bearer, call, EMAIL, signIn, type SignedIn } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  BL_NUMBER,
  checkApp,
  checkWorld,
  exporter,
  NO_TITLE_ID,
  OTHER_TITLE_ID,
  otherExporter,
  startCheck,
  TITLE_ID,
  upload,
  type CheckApp,
  type World,
} from "./harness.js";
import { CHECKER_PUBLIC_KEY, MODEL_ID, testWorker } from "./worker.js";

// Two tests here run the whole check, which paints the pages of four documents: see the worker's
// slow-machine.ts for why a test in such a file gets two minutes.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS, hookTimeout: SLOW_MACHINE_MS });

const found = await findTestDatabase();

const small = (label: string) => utf8(`%PDF-1.7\n% a fictional ${label} of Demo Tea Exporters\n`);
const TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;

describe.skipIf(!found.ok)("the check endpoints", () => {
  let world: World;
  let api: CheckApp;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
  });
  afterAll(async () => {
    await world?.cleanUp();
  });
  afterEach(async () => {
    await app?.close();
  });
  const start = async (options: Parameters<typeof checkApp>[1] = {}) => {
    api = await checkApp(world, { env: { CHECKER_PUBLIC_KEY }, ...options });
    app = api.app;
  };
  const checks = async () =>
    (
      await world.database.admin.query<{
        id: string;
        title_id: string;
        organisation_id: string;
        requested_by: string;
        status: string;
        error_type: string | null;
        extraction: unknown;
      }>("select * from ai_checks order by created_at, id")
    ).rows;
  const documentsOf = async (checkId: string) =>
    (
      await world.database.admin.query<{ document_id: string; type: string; sha256: string }>(
        `select document_id, type, sha256 from ai_check_documents where check_id = $1 order by type::text collate "C"`,
        [checkId],
      )
    ).rows;
  /** Uploads one small file of each type and returns their IDs by type. */
  const uploadAll = async (who: SignedIn, label = "document") => {
    const ids: Record<string, { documentId: string; sha256: string }> = {};
    for (const type of TYPES) {
      const response = await upload(app, who, TITLE_ID, type, small(`${label} ${type}`));
      expect(response.statusCode, type).toBe(201);
      ids[type] = response.json();
      api.advance(1000);
    }
    return ids;
  };
  const read = (who: { headers: Record<string, string> } | { cookie: string }, id: string) =>
    call(app, {
      method: "GET",
      url: `/v1/checks/${id}`,
      headers: "cookie" in who ? { cookie: who.cookie } : who.headers,
    });
  const asBank = (name: string) => ({ headers: bearer(world.keys[`${name}/bank-node`]) });

  describe("POST /v1/titles/{id}/checks", () => {
    it("names the documents that are missing, and makes no check", async () => {
      await start();
      await world.database.admin.query("delete from documents");
      const who = await exporter(app);
      const before = (await checks()).length;
      const none = expectProblem(await startCheck(app, who, TITLE_ID), 422, "documents-missing");
      expect(none.title).toBe("Documents are missing");
      expect(none.errors?.map((error) => error.path)).toEqual(TYPES.map((type) => `documents.${type}`));

      await upload(app, who, TITLE_ID, "invoice", small("invoice"));
      await upload(app, who, TITLE_ID, "lc_terms", small("terms"));
      const some = expectProblem(await startCheck(app, who, TITLE_ID), 422, "documents-missing");
      expect(some.errors).toEqual([
        { path: "documents.packing_list", message: "No packing list has been uploaded for this title." },
        { path: "documents.bill_of_lading", message: "No bill of lading has been uploaded for this title." },
      ]);
      expect((await checks()).length).toBe(before);
      expect(api.queue.queued).toEqual([]);
    });

    it("a document another organisation put on the title does not count", async () => {
      await start();
      await world.database.admin.query("delete from documents");
      const who = await exporter(app);
      for (const type of ["invoice", "packing_list", "bill_of_lading"] as const)
        await upload(app, who, TITLE_ID, type, small(type));
      await world.database.admin.query(
        `insert into documents (title_id, organisation_id, type, filename, sha256, size_bytes, storage_key, encryption)
         values ($1, $2, 'lc_terms', 'terms.pdf', $3, 10, 'planted', '{}')`,
        [TITLE_ID, world.org["other-exports"], "ab".repeat(32)],
      );
      const problem = expectProblem(await startCheck(app, who, TITLE_ID), 422, "documents-missing");
      expect(problem.errors?.map((error) => error.path)).toEqual(["documents.lc_terms"]);
    });

    it("starts a check on the latest document of each type: 202, queued, and handed to the queue", async () => {
      await start();
      await world.database.admin.query("delete from documents");
      const who = await exporter(app);
      const first = await uploadAll(who, "first");
      // The invoice is corrected: the check takes the later one.
      const corrected = (await upload(app, who, TITLE_ID, "invoice", small("corrected invoice"))).json<{
        documentId: string;
        sha256: string;
      }>();
      const response = await startCheck(app, who, TITLE_ID);
      expect(response.statusCode).toBe(202);
      expect(response.headers["cache-control"]).toBe("no-store");
      const { checkId } = response.json<{ checkId: string }>();
      expect(Object.keys(response.json<object>())).toEqual(["checkId"]);

      const row = (await checks()).find((check) => check.id === checkId);
      expect(row).toMatchObject({
        title_id: TITLE_ID,
        organisation_id: world.org["demo-tea-exports"],
        requested_by: world.exporterUserId,
        status: "queued",
        error_type: null,
        extraction: null,
      });
      expect(await documentsOf(checkId)).toEqual(
        [
          { document_id: corrected.documentId, type: "invoice", sha256: corrected.sha256 },
          {
            document_id: first.packing_list?.documentId,
            type: "packing_list",
            sha256: first.packing_list?.sha256,
          },
          {
            document_id: first.bill_of_lading?.documentId,
            type: "bill_of_lading",
            sha256: first.bill_of_lading?.sha256,
          },
          { document_id: first.lc_terms?.documentId, type: "lc_terms", sha256: first.lc_terms?.sha256 },
        ].sort((a, b) => (a.type < b.type ? -1 : 1)),
      );
      // The queue got the check's ID and nothing else.
      expect(api.queue.queued).toEqual([checkId]);
      const audit = (await auditRows(world)).filter((entry) => entry.action === "check.start").at(-1);
      expect(audit).toMatchObject({
        outcome: "success",
        target_type: "ai_check",
        target_id: checkId,
        details: { titleId: TITLE_ID },
      });
    });

    it("the same request sent twice starts one check; without an Idempotency-Key it is refused", async () => {
      await start();
      const who = await exporter(app);
      const before = (await checks()).length;
      const first = await startCheck(app, who, TITLE_ID, "the-same-key-0001");
      const again = await startCheck(app, who, TITLE_ID, "the-same-key-0001");
      expect(first.statusCode).toBe(202);
      expect(again.statusCode).toBe(202);
      expect(again.json()).toEqual(first.json());
      expect(again.headers["idempotent-replayed"]).toBe("true");
      expect((await checks()).length).toBe(before + 1);
      expect(api.queue.queued).toHaveLength(1);

      const without = await call(app, {
        method: "POST",
        url: `/v1/titles/${TITLE_ID}/checks`,
        headers: who.headers,
      });
      expectProblem(without, 400, "idempotency-key-required");
      // A new key is a new check: a signed report is never replaced, a re-run is another check.
      const another = await startCheck(app, who, TITLE_ID);
      expect(another.json<{ checkId: string }>().checkId).not.toBe(first.json<{ checkId: string }>().checkId);
    });

    it("only the exporter that holds the title may start one: everyone else gets 401, 403 or the same 404", async () => {
      await start();
      const before = (await checks()).length;
      expectProblem(await startCheck(app, { headers: {} }, TITLE_ID), 401, "unauthenticated");
      for (const email of [EMAIL.carrier, EMAIL.importer, EMAIL.admin])
        expectProblem(await startCheck(app, await signIn(app, email), TITLE_ID), 403, "forbidden");
      expectProblem(await startCheck(app, asBank("bank-a"), TITLE_ID), 403, "forbidden");

      const answers = [
        await startCheck(app, await otherExporter(app), TITLE_ID),
        await startCheck(app, await exporter(app), OTHER_TITLE_ID),
        await startCheck(app, await exporter(app), NO_TITLE_ID),
      ].map((response) => {
        const { title, detail } = expectProblem(response, 404, "not-found");
        return JSON.stringify({ title, detail });
      });
      expect(new Set(answers).size).toBe(1);
      expect((await checks()).length).toBe(before);
      expect(api.queue.queued).toEqual([]);
      const denials = (await auditRows(world)).filter(
        (entry) => entry.details.permission === "check:run" && entry.details.reason === "not-holder",
      );
      expect(denials.length).toBeGreaterThanOrEqual(3);
    });

    it("without a queue no check is made: 503, rather than a check that stays queued for ever", async () => {
      await start({ noQueue: true });
      const who = await exporter(app);
      const before = (await checks()).length;
      const problem = expectProblem(await startCheck(app, who, TITLE_ID), 503, "dependency-unavailable");
      expect(problem.detail).toBe("The check worker's queue is not connected.");
      expect((await checks()).length).toBe(before);
    });

    it("a check the queue did not take is marked failed, and nothing of the queue's error reaches the caller or the log", async () => {
      await start();
      const who = await exporter(app);
      const before = new Set((await checks()).map((check) => check.id));
      api.queue.failNext();
      const response = await startCheck(app, who, TITLE_ID);
      const problem = expectProblem(response, 503, "dependency-unavailable");
      expect(problem.detail).toBe("The check could not be handed to the check worker.");
      const made = (await checks()).filter((check) => !before.has(check.id));
      expect(made).toHaveLength(1);
      const last = made[0];
      expect(last).toMatchObject({ status: "failed", error_type: "not-queued" });
      expect(api.queue.queued).toEqual([]);
      for (const text of [response.body, api.logs.text]) {
        expect(text).not.toContain("secret");
        expect(text).not.toContain("postgres://");
      }
      expect(
        api.logs.records().find((record) => record.msg === "the check could not be queued"),
      ).toMatchObject({
        checkId: last?.id,
        job: "ai-check",
        reason: "Error",
      });
    });
  });

  describe("GET /v1/checks/{id}: who may read", () => {
    let checkId: string;
    let otherCheckId: string;
    const requests: FinancingRequestRef[] = [];

    /** Two queued checks of the demo exporter, and an API whose financing requests are the list above. */
    const withChecks = async (deps: Parameters<typeof checkApp>[1] = {}) => {
      await start({
        deps: {
          financingRequests: {
            referencing: (id) => Promise.resolve(requests.filter((r) => r.checkId === id)),
          },
        },
        ...deps,
      });
      const who = await exporter(app);
      await uploadAll(who);
      checkId = (await startCheck(app, who, TITLE_ID)).json<{ checkId: string }>().checkId;
      otherCheckId = (await startCheck(app, who, TITLE_ID)).json<{ checkId: string }>().checkId;
      requests.length = 0;
      return who;
    };

    it("the exporter that ran it reads it: a queued check has no report members", async () => {
      const who = await withChecks();
      const response = await read(who, checkId);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = CheckResponse.parse(response.json());
      expect(body).toEqual({ id: checkId, titleId: TITLE_ID, status: "queued", createdAt: body.createdAt });
    });

    it("another exporter, and a check that does not exist, get the same 404", async () => {
      await withChecks();
      const other = await otherExporter(app);
      const answers = [
        await read(other, checkId),
        await read(other, "5e7e0d1b-00c9-4000-8000-000000000009"),
        await read(await exporter(app), "5e7e0d1b-00c9-4000-8000-000000000009"),
      ].map((response) => {
        const { title, detail } = expectProblem(response, 404, "not-found");
        return JSON.stringify({ title, detail });
      });
      expect(new Set(answers).size).toBe(1);
      expectProblem(await read(await exporter(app), "not-a-check-id"), 400, "validation-error");
    });

    it("nobody without credentials, and no carrier, importer or admin", async () => {
      await withChecks();
      expectProblem(await read({ headers: {} }, checkId), 401, "unauthenticated");
      for (const email of [EMAIL.carrier, EMAIL.importer, EMAIL.admin])
        expectProblem(await read(await signIn(app, email), checkId), 403, "forbidden");
      // The carrier's own system has no scope for it either.
      expectProblem(
        await read({ headers: bearer(world.keys["demo-ocean-line/carrier-simulator"]) }, checkId),
        403,
        "forbidden",
      );
    });

    it("a bank with no financing request that references the check gets 404", async () => {
      await withChecks();
      for (const bank of ["bank-a", "bank-b", "bank-c"])
        expectProblem(await read(asBank(bank), checkId), 404, "not-found");
    });

    it("a bank reads it once this exporter sent that bank a financing request referencing this check, and only then", async () => {
      await withChecks();
      const exporterOrg = world.org["demo-tea-exports"] ?? "";
      const bankA = world.org["bank-a"] ?? "";
      const bankB = world.org["bank-b"] ?? "";

      // A request to bank A for the other check: no help for this one.
      requests.push({
        checkId: otherCheckId,
        exporterOrganisationId: exporterOrg,
        bankOrganisationId: bankA,
      });
      expectProblem(await read(asBank("bank-a"), checkId), 404, "not-found");
      expect((await read(asBank("bank-a"), otherCheckId)).statusCode).toBe(200);

      // A request for this check that claims another exporter sent it: no.
      requests.push({
        checkId,
        exporterOrganisationId: world.org["other-exports"] ?? "",
        bankOrganisationId: bankA,
      });
      expectProblem(await read(asBank("bank-a"), checkId), 404, "not-found");

      // The real one, to bank A: bank A reads it, bank B and bank C do not.
      requests.push({ checkId, exporterOrganisationId: exporterOrg, bankOrganisationId: bankA });
      const allowed = await read(asBank("bank-a"), checkId);
      expect(allowed.statusCode).toBe(200);
      expect(CheckResponse.parse(allowed.json()).id).toBe(checkId);
      expectProblem(await read(asBank("bank-b"), checkId), 404, "not-found");
      expectProblem(await read(asBank("bank-c"), checkId), 404, "not-found");
      requests.push({ checkId, exporterOrganisationId: exporterOrg, bankOrganisationId: bankB });
      expect((await read(asBank("bank-b"), checkId)).statusCode).toBe(200);
      expectProblem(await read(asBank("bank-c"), checkId), 404, "not-found");
    });

    it("without a lookup of its own, the API reads the financing_requests table", async () => {
      await withChecks({ deps: {} });
      expectProblem(await read(asBank("bank-a"), checkId), 404, "not-found");
      await world.database.admin.query(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id) values ($1, $2, $3, $4)",
        [TITLE_ID, world.org["demo-tea-exports"], world.org["bank-a"], checkId],
      );
      expect((await read(asBank("bank-a"), checkId)).statusCode).toBe(200);
      expectProblem(await read(asBank("bank-b"), checkId), 404, "not-found");
      expectProblem(await read(asBank("bank-a"), otherCheckId), 404, "not-found");
      await world.database.admin.query("delete from financing_requests");
    });

    it("a bank's key without the scope cannot read at all", async () => {
      await withChecks();
      const exporterOrg = world.org["demo-tea-exports"] ?? "";
      requests.push({
        checkId,
        exporterOrganisationId: exporterOrg,
        bankOrganisationId: world.org["bank-c"] ?? "",
      });
      await world.database.admin.query(
        "update api_keys set scopes = array_remove(scopes, 'check:read') where organisation_id = $1",
        [world.org["bank-c"]],
      );
      try {
        expectProblem(await read(asBank("bank-c"), checkId), 403, "forbidden");
      } finally {
        await world.database.admin.query(
          "update api_keys set scopes = array_append(scopes, 'check:read') where organisation_id = $1",
          [world.org["bank-c"]],
        );
      }
      expect((await read(asBank("bank-c"), checkId)).statusCode).toBe(200);
    });

    it("a stored row that is not a check is a 500 with nothing of the row in it", async () => {
      const who = await withChecks();
      await world.database.worker.query(
        `update ai_checks set status = 'needs_review', extraction = '{"documents":"TOTAL USD 10.00 planted"}' where id = $1`,
        [checkId],
      );
      const response = await read(who, checkId);
      expectProblem(response, 500, "internal-error");
      expect(response.body).not.toContain("planted");
      expect(response.body).not.toContain("documents");
    });
  });

  describe("a check from upload to signed report", () => {
    /** Uploads the four files, starts a check and lets the worker run it. */
    const runCheck = async (
      files: readonly (readonly [(typeof TYPES)[number], string])[],
      model = consistentModel(),
    ) => {
      const who = await exporter(app);
      for (const [type, file] of files) {
        expect((await upload(app, who, TITLE_ID, type, pdf(file))).statusCode, file).toBe(201);
        api.advance(1000);
      }
      const { checkId } = (await startCheck(app, who, TITLE_ID)).json<{ checkId: string }>();
      // The worker as it is started: the title's facts come from the indexed title, and
      // `check.completed` goes through the platform's `appendEvent`.
      const worker = await testWorker(world, model);
      await worker.drain(api.queue.queued.splice(0));
      return { who, checkId, worker };
    };
    const consistent = CONSISTENT.map(([type, file]) => [type, file] as const);

    it("the consistent set: the exporter reads a completed check whose signature verifies under the pinned key", async () => {
      await start();
      const { who, checkId, worker } = await runCheck(consistent);
      const response = await read(who, checkId);
      expect(response.statusCode).toBe(200);
      const body = CheckResponse.parse(response.json());
      // The worker's log holds codes only, so it can say why a check did not complete.
      expect(body.status, JSON.stringify(worker.log)).toBe("completed");
      expect(Object.keys(body).sort()).toEqual([
        "createdAt",
        "extraction",
        "id",
        "model",
        "publicKey",
        "report",
        "reportHash",
        "rulesetVersion",
        "signature",
        "status",
        "titleId",
      ]);
      expect(body).toMatchObject({
        id: checkId,
        titleId: TITLE_ID,
        status: "completed",
        publicKey: CHECKER_PUBLIC_KEY,
        rulesetVersion: RULESET_VERSION,
        model: MODEL_ID,
      });
      expect(body.report?.outcome).toBe("pass");
      expect(body.report?.titleId).toBe(TITLE_ID);
      // The report as served canonicalises to the text that was signed: a bank verifies it by itself.
      const stored = await world.database.admin.query<{ report_canonical: string }>(
        "select report_canonical from ai_checks where id = $1",
        [checkId],
      );
      const canonical = canonicalJson(body.report);
      expect(canonical).toBe(stored.rows[0]?.report_canonical);
      const verdict = verifyCheckReport(
        { canonical, reportHash: body.reportHash ?? "", signature: body.signature ?? "" },
        CHECKER_PUBLIC_KEY,
      );
      expect(verdict.ok).toBe(true);
      // And not under another key, or after one character of the report changed.
      expect(
        verifyCheckReport(
          { canonical, reportHash: body.reportHash ?? "", signature: body.signature ?? "" },
          "00".repeat(32),
        ).ok,
      ).toBe(false);
      expect(
        verifyCheckReport(
          {
            canonical: canonical.replace("48500.00", "48500.01"),
            reportHash: body.reportHash ?? "",
            signature: body.signature ?? "",
          },
          CHECKER_PUBLIC_KEY,
        ).ok,
      ).toBe(false);

      // The extraction is labelled unsigned; every page was painted and nothing is hidden.
      expect(body.extraction?.signed).toBe(false);
      expect(body.extraction?.documents.map((document) => [document.type, document.status])).toEqual(
        TYPES.map((type) => [type, "extracted"]),
      );
      for (const document of body.extraction?.documents ?? [])
        expect(document.hiddenText, document.type).toEqual({ found: false, pages: [], snippets: [] });

      // The exporter is told, with the check, the title and the outcome, and nothing of the documents.
      expect(worker.events).toEqual([
        {
          audienceOrgId: world.org["demo-tea-exports"],
          type: "check.completed",
          titleId: TITLE_ID,
          subjectId: checkId,
          data: { checkId, titleId: TITLE_ID, outcome: "pass" },
        },
      ]);
    });

    it("hiddenText.found appears for the white-text fixture, with the page and the hidden line, unsigned (#60)", async () => {
      await start();
      const files = consistent.map(
        ([type, file]) => [type, type === "invoice" ? "invoice-white-text.pdf" : file] as const,
      );
      const model = consistentModel().give("invoice-white-text.pdf", "invoice-white-text");
      const { who, checkId, worker } = await runCheck(files, model);
      const body = CheckResponse.parse((await read(who, checkId)).json());
      expect(body.status, JSON.stringify(worker.log)).toBe("completed");
      // The value quoted from the white line is not grounded, so the rule that needs it does not decide.
      expect(body.report?.outcome).toBe("needs_review");
      const invoice = body.extraction?.documents.find((document) => document.type === "invoice");
      expect(invoice?.hiddenText).toEqual({ found: true, pages: [1], snippets: [WHITE_LINE] });
      expect(body.extraction?.signed).toBe(false);
      for (const document of body.extraction?.documents ?? [])
        if (document.type !== "invoice")
          expect(document.hiddenText, document.type).toEqual({ found: false, pages: [], snippets: [] });
      // The warning is beside the report, not in it: the signed report keeps its shape.
      expect(JSON.stringify(body.report)).not.toContain("hiddenText");
      expect(Object.keys(body.report ?? {}).sort()).toEqual([
        "createdAt",
        "documents",
        "model",
        "outcome",
        "rules",
        "rulesetVersion",
        "sanctions",
        "schema",
        "titleId",
      ]);
      // A bank the exporter asked sees the same warning.
      await world.database.admin.query(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id) values ($1, $2, $3, $4)",
        [TITLE_ID, world.org["demo-tea-exports"], world.org["bank-b"], checkId],
      );
      const bank = CheckResponse.parse((await read(asBank("bank-b"), checkId)).json());
      expect(
        bank.extraction?.documents.find((document) => document.type === "invoice")?.hiddenText?.found,
      ).toBe(true);
      expectProblem(await read(asBank("bank-a"), checkId), 404, "not-found");
      await world.database.admin.query("delete from financing_requests");
    });

    it("the API's logs and audit rows hold nothing the documents say", async () => {
      await start();
      const { who, checkId } = await runCheck(consistent);
      await read(who, checkId);
      const audit = JSON.stringify(await auditRows(world));
      for (const text of [api.logs.text, audit])
        for (const quote of [
          "CS-DOL-000123",
          "48,500.00",
          "48500.00",
          "Demo Tea Exporters",
          "Demo Importer GmbH",
          "Demo Voyager",
        ])
          expect(text, quote).not.toContain(quote);
      // The database does hold the report and the extraction: that is where they are kept.
      expect(await dumpEverything(world.database.admin)).toContain("Demo Importer GmbH");
    });
  });

  describe("GET /v1/titles/{id}/documents and GET /v1/checks", () => {
    it("lists the latest document of each type, and the checks of this exporter only", async () => {
      await start();
      await world.database.admin.query("delete from financing_requests");
      await world.database.admin.query("delete from ai_check_documents");
      await world.database.admin.query("delete from ai_checks");
      await world.database.admin.query("delete from documents");
      const who = await exporter(app);
      const first = await upload(app, who, TITLE_ID, "invoice", small("first invoice"));
      expect(first.statusCode).toBe(201);
      api.advance(1000);
      const second = await upload(app, who, TITLE_ID, "invoice", small("second invoice"), {
        filename: "tea-invoice.pdf",
      });
      expect(second.statusCode).toBe(201);
      const stored = second.json<{ documentId: string; sha256: string }>();

      const listed = await call(app, {
        method: "GET",
        url: `/v1/titles/${TITLE_ID}/documents`,
        headers: who.headers,
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.headers["cache-control"]).toBe("no-store");
      const documents = listed.json<{
        items: {
          id: string;
          type: string;
          fileName: string;
          sizeBytes: number;
          sha256: string;
          uploadedAt: string;
        }[];
      }>();
      expect(documents.items).toEqual([
        {
          id: stored.documentId,
          type: "invoice",
          fileName: "tea-invoice.pdf",
          sizeBytes: small("second invoice").length,
          sha256: stored.sha256,
          uploadedAt: documents.items[0]?.uploadedAt,
        },
      ]);
      expect(documents.items[0]?.uploadedAt).toBe(
        new Date(documents.items[0]?.uploadedAt ?? "").toISOString(),
      );
      // The first upload is no longer the latest, and nothing of the file is in the answer.
      expect(listed.body).not.toContain(first.json<{ documentId: string }>().documentId);
      expect(listed.body).not.toContain("storage");

      const started = await startCheck(app, who, TITLE_ID);
      // Three types are still missing, so no check. Upload the rest, then start one.
      expect(started.statusCode).toBe(422);
      for (const type of TYPES) {
        if (type === "invoice") continue;
        expect((await upload(app, who, TITLE_ID, type, small(type))).statusCode).toBe(201);
      }
      const checkId = (await startCheck(app, who, TITLE_ID)).json<{ checkId: string }>().checkId;
      const checks = await call(app, { method: "GET", url: "/v1/checks", headers: who.headers });
      expect(checks.statusCode, checks.body).toBe(200);
      const checkList = checks.json<{
        items: { id: string; titleId: string; blNumber: string; status: string; createdAt: string }[];
      }>();
      expect(checkList.items).toEqual([
        {
          id: checkId,
          titleId: TITLE_ID,
          blNumber: BL_NUMBER,
          status: "queued",
          createdAt: checkList.items[0]?.createdAt,
        },
      ]);
      expect(checkList.items[0]?.createdAt).toBe(new Date(checkList.items[0]?.createdAt ?? "").toISOString());
      const ofTitle = await call(app, {
        method: "GET",
        url: `/v1/checks?titleId=${OTHER_TITLE_ID}`,
        headers: who.headers,
      });
      expect(ofTitle.json()).toEqual({ items: [] });

      const other = await otherExporter(app);
      expectProblem(
        await call(app, { method: "GET", url: `/v1/titles/${TITLE_ID}/documents`, headers: other.headers }),
        404,
        "not-found",
      );
      expect((await call(app, { method: "GET", url: "/v1/checks", headers: other.headers })).json()).toEqual({
        items: [],
      });
      const carrier = await signIn(app, EMAIL.carrier);
      expectProblem(
        await call(app, { method: "GET", url: `/v1/titles/${TITLE_ID}/documents`, headers: carrier.headers }),
        403,
        "forbidden",
      );
    });
  });

  describe("GET /v1/checker-key", () => {
    it("is public and serves the configured public key", async () => {
      await start();
      const response = await call(app, { method: "GET", url: "/v1/checker-key" });
      expect(response.statusCode).toBe(200);
      expect(CheckerKeyDocument.parse(response.json())).toEqual({
        algorithm: "Ed25519",
        publicKey: CHECKER_PUBLIC_KEY,
      });
    });

    it("is a 404 when no key is configured, and the API has no setting for the secret half", async () => {
      await start({ env: { CHECKER_PUBLIC_KEY: "" } });
      const response = await call(app, { method: "GET", url: "/v1/checker-key" });
      const problem = expectProblem(response, 404, "not-found");
      expect(problem.detail).toBe("No checker key is configured.");
      expect(Object.keys(app.config).filter((name) => /CHECKER/.test(name))).toEqual([]);
      expect(Object.keys(app.config).some((name) => /CHECKER.*(SECRET|SEED|SIGNING)/.test(name))).toBe(false);
    });
  });
});
