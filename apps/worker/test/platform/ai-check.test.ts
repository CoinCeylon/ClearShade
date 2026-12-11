import { createDb, installJobQueue } from "@clearshade/api/db";
import { canonicalJson, CheckResponse, verifyCheckReport } from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { App } from "../../../api/src/app.js";
import { pgBossCheckQueue } from "../../../api/src/checks/queue.js";
import { bearer, call, type SignedIn } from "../../../api/test/auth/harness.js";
import { errorCode } from "../../../api/test/db/harness.js";
import {
  BL_SALT,
  checkApp,
  checkWorld,
  DOCUMENT_KEY,
  exporter,
  indexedDatum,
  ISSUED,
  otherExporter,
  runtimeConnection,
  startCheck,
  TITLE_ID,
  upload,
  type World,
} from "../../../api/test/checks/harness.js";
import { AiCheckRetry, type AiCheckLogEntry } from "../../src/checks/ai-check.job.js";
import { CheckerKey } from "../../src/checks/checker-key.js";
import { sealedFilesIn } from "../../src/checks/pg/storage-config.js";
import { aiCheckJobHandler, type AiCheckJobLog } from "../../src/checks/register.js";
import { aiCheckDeps } from "../../src/checks/start.js";
import { sweepQueuedChecks } from "../../src/checks/sweep.js";
import { pgBossQueue } from "../../src/runtime/queue.js";
import { startWorker, type RunningWorker } from "../../src/runtime/worker.js";
import { CONSISTENT, consistentModel, pdf, type FakeModel } from "../checks/extraction-fixtures.js";
import { FICTIONAL_MANIFEST, NOW } from "../checks/fixtures.js";
import { paintUnhurried, SLOW_MACHINE_MS } from "../checks/slow-machine.js";
import { collectLog, FakeChain, findDatabase, TARGETS } from "./harness.js";

/*
 * A check from the route to the report, with nothing faked but the model and the chain:
 *
 *   the API (apps/api/src, built by `buildApp`)   upload, start a check, read it, read the event feed
 *   pg-boss 12 in the test database               installed by the owner role, used by the runtime role
 *   the worker's runtime (`startWorker`)          takes the `ai-check` job from the queue, and sweeps
 *                                                 for checks that were stored and never queued
 *   the check as `main.ts` puts it together       `aiCheckDeps`, on a pool of the role clearshade_worker:
 *                                                 its stores, the title's facts from the indexed title,
 *                                                 and `check.completed` through the platform's appendEvent
 *
 * The model answers from the hand-written stand-ins: no model is called. The chain is empty: the
 * title's datum is in the database in the form the indexer stores it (the harness writes it).
 *
 * Keys are fixed bytes made here: a checker seed of the bytes 0 to 31, and the API tests' document
 * key (32 bytes of 0x05). They sign and open nothing real.
 *
 * The tests run in the order they are written, on one database: each builds on the checks before it.
 */
// A check paints the pages of four documents, and the queue is polled twice a second: see
// slow-machine.ts for why a test that runs a whole check gets two minutes.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS, hookTimeout: SLOW_MACHINE_MS });

const found = await findDatabase();

const CHECKER_SEED = Uint8Array.from({ length: 32 }, (_, index) => index);
const CHECKER_PUBLIC_KEY = CheckerKey.fromSeed(CHECKER_SEED).publicKeyHex;
const NO_RIGHT = "42501";

type Types = (typeof CONSISTENT)[number][0];

describe.skipIf(!found.ok)("an AI check from the route to the signed report, on the real queue", () => {
  let world: World;
  let app: App;
  /** Moves the API's clock on, so that a later upload is later. */
  let advance: (ms: number) => void = () => undefined;
  let worker: RunningWorker | undefined;
  let model: FakeModel;
  let who: SignedIn;
  const checkLog: (AiCheckLogEntry | AiCheckJobLog)[] = [];
  const runtimeLog = collectLog();
  const queueErrors: string[] = [];

  /** The check's environment, as `.env` would give it. */
  const env = () => ({
    CHECKER_ED25519_SECRET: Buffer.from(CHECKER_SEED).toString("hex"),
    DOCUMENT_ENCRYPTION_KEY: DOCUMENT_KEY.toString("base64"),
    SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST,
  });
  /** The check as the worker's entry point builds it, on the worker role's pool, with the fake model. */
  const checkDeps = () => {
    const deps = aiCheckDeps({
      pool: world.database.worker,
      db: createDb(world.database.worker),
      env: env(),
      model,
      files: sealedFilesIn(world.folder),
      now: () => NOW,
      log: (entry) => checkLog.push(entry),
    });
    // The job's own painter has a time limit that a loaded machine can miss (slow-machine.ts).
    deps.paintPage = paintUnhurried;
    return deps;
  };
  const startRuntime = async () => {
    const { connectionString, options } = runtimeConnection(world, found.ok ? found.url : "");
    const address = new URL(connectionString);
    address.searchParams.set("options", options);
    worker = await startWorker({
      db: createDb(world.database.app),
      chain: new FakeChain(),
      queue: pgBossQueue({ connectionString: address.href, log: runtimeLog, pollingIntervalSeconds: 0.5 }),
      targets: { ...TARGETS, registry: null, title: null },
      log: runtimeLog,
      organisationOfKeyHash: () => Promise.resolve(null),
      confirmationDepth: 3,
      pollSeconds: 3600,
      rollbackWindowBlocks: 20,
      // The sweep every two seconds, not every minute: a worker that restarts takes up the sweep's
      // own schedule, and a test should not wait a minute for the next run.
      aiCheck: { deps: checkDeps(), log: (entry) => checkLog.push(entry), sweep: { everySeconds: 2 } },
    });
  };

  /** pg-boss as the runtime role, started, with nothing working its queues: for a sweep called by hand. */
  const sweepQueue = async () => {
    const { connectionString, options } = runtimeConnection(world, found.ok ? found.url : "");
    const address = new URL(connectionString);
    address.searchParams.set("options", options);
    const queue = pgBossQueue({ connectionString: address.href, log: collectLog() });
    await queue.start();
    return queue;
  };

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
    await installJobQueue(world.database.owner);
    const { connectionString, options } = runtimeConnection(world, found.url);
    const api = await checkApp(world, {
      env: { CHECKER_PUBLIC_KEY },
      deps: {
        checkQueue: pgBossCheckQueue({
          connectionString,
          connectionOptions: options,
          onError: (reason) => queueErrors.push(reason),
        }),
      },
    });
    app = api.app;
    advance = (ms) => api.advance(ms);
    who = await exporter(app);
    model = consistentModel().give("invoice-over-amount.pdf", "invoice-over-amount");
  });
  afterEach(async () => {
    await worker?.stop({ timeoutMs: 20_000 });
    worker = undefined;
  });
  afterAll(async () => {
    await app?.close();
    await world?.cleanUp();
  });

  const admin = <R extends Record<string, unknown>>(text: string, values?: unknown[]) =>
    world.database.admin.query<R>(text, values);
  const put = async (type: Types, file: string) => {
    expect((await upload(app, who, TITLE_ID, type, pdf(file))).statusCode, file).toBe(201);
    advance(1000);
  };
  const begin = async () => {
    const response = await startCheck(app, who, TITLE_ID);
    expect(response.statusCode).toBe(202);
    return response.json<{ checkId: string }>().checkId;
  };
  const read = async (checkId: string, as: Pick<SignedIn, "headers"> = who) =>
    call(app, { method: "GET", url: `/v1/checks/${checkId}`, headers: as.headers });
  const statusOf = async (checkId: string) => CheckResponse.parse((await read(checkId)).json()).status;
  /** Waits for the worker to finish the check, and gives it back as the route serves it. */
  const completed = async (checkId: string) => {
    await expect
      .poll(() => statusOf(checkId), { timeout: 90_000, interval: 250, message: JSON.stringify(checkLog) })
      .toBe("completed");
    return CheckResponse.parse((await read(checkId)).json());
  };
  const verifies = (body: CheckResponse) =>
    verifyCheckReport(
      {
        canonical: canonicalJson(body.report),
        reportHash: body.reportHash ?? "",
        signature: body.signature ?? "",
      },
      CHECKER_PUBLIC_KEY,
    ).ok;
  const rule = (body: CheckResponse, id: string) => body.report?.rules.find((entry) => entry.id === id);
  const feedOf = async (as: Pick<SignedIn, "headers">) => {
    const response = await call(app, { method: "GET", url: "/v1/events", headers: as.headers });
    expect(response.statusCode).toBe(200);
    return response.json<{
      data: { type: string; titleId: string | null; data: Record<string, unknown> }[];
    }>().data;
  };
  const jobs = async () =>
    (
      await admin<{ state: string; data: unknown; retry_count: number }>(
        "select state, data, retry_count from pgboss.job where name = 'ai-check' order by created_on",
      )
    ).rows;
  /** The jobs of one check: there is never more than one. */
  const jobsOf = async (checkId: string) =>
    (
      await admin<{ id: string; state: string; data: unknown }>(
        "select id, state, data from pgboss.job where name = 'ai-check' and data ->> 'checkId' = $1",
        [checkId],
      )
    ).rows;
  const eventsOf = async (checkId: string) =>
    (await admin("select 1 from events where subject_id = $1", [checkId])).rowCount;
  /**
   * A check as the API stores it (its own role, the columns it may set, the latest document of each
   * type), and nothing sent to the queue: what is left when the API stops between the two.
   */
  const storedWithoutJob = async (age: "just now" | "ten minutes ago"): Promise<string> => {
    const [made] = (
      await world.database.app.query<{ id: string }>(
        `with c as (insert into ai_checks (title_id, requested_by, organisation_id, created_at)
                    values ($1, $2, $3, now() - $4::interval) returning id),
              d as (insert into ai_check_documents (check_id, document_id, type, sha256)
                    select c.id, x.document_id, x.type, x.sha256 from c,
                      (select distinct on (type) id as document_id, type, sha256 from documents
                       where title_id = $1 order by type, created_at desc) x)
         select id from c`,
        [
          TITLE_ID,
          world.exporterUserId,
          world.org["demo-tea-exports"],
          age === "just now" ? "0 seconds" : "10 minutes",
        ],
      )
    ).rows;
    return made?.id ?? "";
  };

  it("a check started through the route waits in the queue, is run by the worker's runtime, and is read back as a signed report", async () => {
    for (const [type, file] of CONSISTENT) await put(type, file);
    // No worker is running yet: the check waits as a job that carries its ID.
    const checkId = await begin();
    expect(await statusOf(checkId)).toBe("queued");
    expect(await jobs()).toEqual([{ state: "created", data: { checkId }, retry_count: 0 }]);

    await startRuntime();
    const body = await completed(checkId);
    expect(body.report?.outcome).toBe("pass");
    expect(body.report?.titleId).toBe(TITLE_ID);
    expect(body.publicKey).toBe(CHECKER_PUBLIC_KEY);
    expect(verifies(body)).toBe(true);
    expect(verifies({ ...body, reportHash: "00".repeat(32) })).toBe(false);
    expect(body.extraction?.signed).toBe(false);
    // The text that was signed is what the database holds, character for character.
    const stored = await admin<{ report_canonical: string; status: string }>(
      "select report_canonical, status from ai_checks where id = $1",
      [checkId],
    );
    expect(stored.rows).toEqual([{ report_canonical: canonicalJson(body.report), status: "completed" }]);

    // R11 was decided on the title as the indexer stored it: the carrier's vessel and voyage, and the
    // document commitment of the datum.
    expect(rule(body, "R11")).toMatchObject({ result: "pass" });

    // The queue ran the job once; the runtime logged it by name, and the check logged codes and counts.
    await expect.poll(async () => (await jobs()).map((job) => job.state)).toEqual(["completed"]);
    expect(runtimeLog.lines.filter((line) => line.job === "ai-check").map((line) => line.message)).toEqual([
      "job done",
    ]);
    expect(checkLog.at(-1)).toMatchObject({ event: "ai-check.job.done", checkId, result: "completed" });
    const logged = JSON.stringify([checkLog, runtimeLog.lines]);
    for (const quote of [
      "CS-DOL-000123",
      "48,500",
      "Demo Tea Exporters",
      "Demo Voyager",
      ISSUED.docSalt,
      BL_SALT,
    ])
      expect(logged, quote).not.toContain(quote);
    expect(queueErrors).toEqual([]);
  });

  it("the exporter reads `check.completed` in its event feed: the check, the title and the outcome, and nobody else hears of it", async () => {
    const [check] = (await admin<{ id: string }>("select id from ai_checks where status = 'completed'")).rows;
    const checkId = check?.id ?? "";
    const feed = await feedOf(who);
    expect(feed.map((event) => event.type)).toEqual(["check.completed"]);
    expect(feed[0]).toMatchObject({
      type: "check.completed",
      titleId: TITLE_ID,
      data: { checkId, titleId: TITLE_ID, outcome: "pass" },
    });
    expect(Object.keys(feed[0]?.data ?? {}).sort()).toEqual(["checkId", "outcome", "titleId"]);

    // One row, addressed to the exporter's organisation, written by the worker's own role.
    const rows = await admin<{ audience_org_id: string; subject_id: string; data: unknown }>(
      "select audience_org_id, subject_id, data from events",
    );
    expect(rows.rows).toEqual([
      {
        audience_org_id: world.org["demo-tea-exports"],
        subject_id: checkId,
        data: { checkId, titleId: TITLE_ID, outcome: "pass" },
      },
    ]);
    // Another exporter and the banks have their own feeds, and this is in none of them.
    expect(await feedOf(await otherExporter(app))).toEqual([]);
    for (const bank of ["bank-a", "bank-b", "bank-c"])
      expect(await feedOf({ headers: bearer(world.keys[`${bank}/bank-node`]) }), bank).toEqual([]);
    // Nothing a document says, and neither of the title's salts, is in the feed.
    const text = JSON.stringify((await admin("select * from events")).rows);
    for (const quote of [
      "CS-DOL",
      "CSDOL",
      "48,500",
      "48500",
      "Demo Importer",
      "Demo Voyager",
      ISSUED.docSalt,
      BL_SALT,
    ])
      expect(text, quote).not.toContain(quote);
  });

  it("the over-amount set fails R02 with both amounts; after the corrected invoice is uploaded, a new check passes", async () => {
    await startRuntime();
    // The exporter uploads an invoice for more than the credit allows.
    await put("invoice", "invoice-over-amount.pdf");
    const first = await completed(await begin());
    expect(first.report?.outcome).toBe("fail");
    expect(rule(first, "R02")).toEqual({
      id: "R02",
      result: "fail",
      detail: "Invoice USD 51,500.00 exceeds the LC amount USD 48,500.00",
    });
    expect(verifies(first)).toBe(true);

    // The corrected invoice replaces it for new checks. The first check keeps its report.
    await put("invoice", "invoice.pdf");
    const second = await completed(await begin());
    expect(second.id).not.toBe(first.id);
    expect(second.report?.outcome).toBe("pass");
    expect(rule(second, "R02")).toMatchObject({ id: "R02", result: "pass" });
    expect(verifies(second)).toBe(true);
    const again = CheckResponse.parse((await read(first.id)).json());
    expect(again).toEqual(first);
    expect(again.report?.outcome).toBe("fail");

    // The exporter heard of each, in order, with its own outcome.
    const feed = await feedOf(who);
    expect(feed.slice(-2).map((event) => event.data)).toEqual([
      { checkId: first.id, titleId: TITLE_ID, outcome: "fail" },
      { checkId: second.id, titleId: TITLE_ID, outcome: "pass" },
    ]);
    // Only the over-amount invoice was new to the model: the other answers came from the cache.
    expect(model.calls.filter((asked) => asked.docType === "invoice")).toHaveLength(2);
    expect(model.calls.filter((asked) => asked.docType !== "invoice")).toHaveLength(3);
  });

  it("R11 follows the datum the indexer stored: another commitment on the chain, and the same bill no longer passes", async () => {
    await startRuntime();
    const datum = (commitment: string) =>
      admin("update titles set datum = $2 where title_id = $1", [
        TITLE_ID,
        JSON.stringify(indexedDatum("0c".repeat(28), world.holderKeyHash, commitment)),
      ]);
    await datum("d1".repeat(32));
    try {
      const body = await completed(await begin());
      expect(body.report?.outcome).toBe("fail");
      expect(rule(body, "R11")).toEqual({
        id: "R11",
        result: "fail",
        detail:
          "Uploaded B/L is not the carrier-issued document: the uploaded file does not match the title's on-chain document commitment",
      });
      // Neither the salt nor either commitment is in the report.
      const text = JSON.stringify(body.report);
      for (const secret of [ISSUED.docSalt, ISSUED.docCommitment, "d1".repeat(32)])
        expect(text).not.toContain(secret);
    } finally {
      await datum(ISSUED.docCommitment);
    }
    expect((await completed(await begin())).report?.outcome).toBe("pass");
  });

  it("a title the indexer has not read yet is not decided on a guess: the job is given back to the queue, and fails the check on its last run", async () => {
    // Without the queue: its waits between runs are 30 seconds and more. The handler is the one the runtime registers.
    const handler = aiCheckJobHandler(checkDeps(), (entry) => checkLog.push(entry));
    const kept = await admin<{ datum: unknown; status: string }>(
      "select datum, status from titles where title_id = $1",
      [TITLE_ID],
    );
    await admin("update titles set datum = null, status = 'issuing' where title_id = $1", [TITLE_ID]);
    const checkId = await storedWithoutJob("just now");
    try {
      for (const retryCount of [0, 1]) {
        const thrown = await handler({ id: "job-x", data: { checkId }, retryCount }).catch(
          (error: unknown) => error,
        );
        expect(thrown).toBeInstanceOf(AiCheckRetry);
        expect((thrown as Error).message).toBe(`ai-check ${checkId}: unexpected-error-TitleFactsUnavailable`);
        // The documents are read; no report exists, and nobody was told of one.
        expect(await statusOf(checkId)).toBe("extracted");
      }
      await expect(handler({ id: "job-x", data: { checkId }, retryCount: 2 })).rejects.toBeInstanceOf(
        AiCheckRetry,
      );
      const row = await admin("select status, error_type, report_canonical from ai_checks where id = $1", [
        checkId,
      ]);
      expect(row.rows).toEqual([
        { status: "failed", error_type: "unexpected-error-TitleFactsUnavailable", report_canonical: null },
      ]);
      expect((await feedOf(who)).some((event) => event.data.checkId === checkId)).toBe(false);
    } finally {
      await admin("update titles set datum = $2, status = $3::title_status where title_id = $1", [
        TITLE_ID,
        JSON.stringify(kept.rows[0]?.datum),
        kept.rows[0]?.status,
      ]);
    }
  });

  it("a check that was stored and never queued is found by the worker's sweep and run once", async () => {
    // The API stopped after it stored the check and before it sent the job.
    const orphan = await storedWithoutJob("ten minutes ago");
    expect(await statusOf(orphan)).toBe("queued");
    expect(await jobsOf(orphan)).toEqual([]);

    // The worker starts, and its sweep runs (here every two seconds; every minute otherwise).
    await startRuntime();
    const body = await completed(orphan);
    expect(body.report?.outcome).toBe("pass");
    expect(verifies(body)).toBe(true);
    // One job, named by the check, and it ran once: one report, one event.
    await expect
      .poll(() => jobsOf(orphan))
      .toEqual([{ id: orphan, state: "completed", data: { checkId: orphan } }]);
    expect(await eventsOf(orphan)).toBe(1);
    expect(runtimeLog.lines.filter((line) => line.alert === "ai-check-requeued")).toMatchObject([
      { level: "warn", sent: 1 },
    ]);

    // A later sweep finds nothing to do: the check is no longer queued.
    await worker?.stop({ timeoutMs: 20_000 });
    worker = undefined;
    const queue = await sweepQueue();
    try {
      expect(await sweepQueuedChecks({ db: createDb(world.database.app), queue })).toEqual({
        found: 0,
        sent: 0,
        alreadyQueued: 0,
      });
    } finally {
      await queue.stop({ timeoutMs: 5000 });
    }
    expect(await jobsOf(orphan)).toHaveLength(1);
    expect(await eventsOf(orphan)).toBe(1);
  });

  it("a check that has its job is not queued again, however often the sweep runs; a new check is left alone for a minute", async () => {
    // No worker is running. The API stored this check and sent its job, which waits.
    const waiting = await begin();
    await admin("update ai_checks set created_at = now() - interval '10 minutes' where id = $1", [waiting]);
    expect(await jobsOf(waiting)).toEqual([{ id: waiting, state: "created", data: { checkId: waiting } }]);
    // And this one was stored a moment ago, with no job.
    const fresh = await storedWithoutJob("just now");

    const db = createDb(world.database.app);
    const queue = await sweepQueue();
    try {
      const [{ now: databaseNow } = { now: new Date() }] = (await admin<{ now: Date }>("select now() as now"))
        .rows;
      const at = (seconds: number) => () => new Date(databaseNow.getTime() + seconds * 1000);

      // Now: the waiting check is found and has its job; the new one is within its minute.
      expect(await sweepQueuedChecks({ db, queue, now: at(1) })).toEqual({
        found: 1,
        sent: 0,
        alreadyQueued: 1,
      });
      expect(await jobsOf(fresh)).toEqual([]);

      // A minute later the new one is found too, and its job is sent: once.
      expect(await sweepQueuedChecks({ db, queue, now: at(62) })).toEqual({
        found: 2,
        sent: 1,
        alreadyQueued: 1,
      });
      // Again, and twice at the same moment, as two workers would: nothing more is sent.
      const more = await Promise.all([
        sweepQueuedChecks({ db, queue, now: at(63) }),
        sweepQueuedChecks({ db, queue, now: at(63) }),
        sweepQueuedChecks({ db, queue, now: at(3600) }),
      ]);
      for (const result of more) expect(result).toEqual({ found: 2, sent: 0, alreadyQueued: 2 });
      for (const checkId of [waiting, fresh])
        expect(await jobsOf(checkId)).toEqual([{ id: checkId, state: "created", data: { checkId } }]);
    } finally {
      await queue.stop({ timeoutMs: 5000 });
    }

    // The worker starts and runs each of them once.
    await startRuntime();
    for (const checkId of [waiting, fresh]) {
      expect((await completed(checkId)).report?.outcome).toBe("pass");
      await expect
        .poll(() => jobsOf(checkId))
        .toEqual([{ id: checkId, state: "completed", data: { checkId } }]);
      expect(await eventsOf(checkId)).toBe(1);
    }
    // The sweep that ran when the worker started sent nothing: every check had its job.
    expect(runtimeLog.lines.filter((line) => line.alert === "ai-check-requeued")).toHaveLength(1);
  });

  it("the check's role cannot do the API's part, and the API's role cannot do the check's", async () => {
    const [check] = (
      await admin<{ id: string }>("select id from ai_checks where status = 'completed' limit 1")
    ).rows;
    for (const statement of [
      "insert into ai_checks (title_id, requested_by, organisation_id, created_at) select title_id, requested_by, organisation_id, now() from ai_checks limit 1",
      "select data from events",
      // The bill number and its salt: the check ran, and told the exporter, without reading either.
      "select bl_salt from titles",
      "select bl_number from titles",
      "select bl_number_normalised from titles",
      "select name from organisations",
      "update titles set datum = '{}'",
      "select 1 from pgboss.job",
    ])
      expect(await errorCode(world.database.worker.query(statement)), statement).toBe(NO_RIGHT);
    for (const statement of [
      `update ai_checks set extraction = '{}' where id = '${check?.id ?? ""}'`,
      "select 1 from ai_page_cache",
      "select 1 from ai_extraction_cache",
    ])
      expect(await errorCode(world.database.app.query(statement)), statement).toBe(NO_RIGHT);
  });
});
