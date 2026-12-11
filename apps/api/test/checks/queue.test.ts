import { utf8 } from "@clearshade/shared";
import { PgBoss } from "pg-boss";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { App } from "../../src/app.js";
import { CheckQueueError, pgBossCheckQueue } from "../../src/checks/queue.js";
import { installJobQueue } from "../../src/db/job-queue.js";
import { call, type SignedIn } from "../auth/harness.js";
import { errorCode, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  checkApp,
  checkWorld,
  exporter,
  runtimeConnection,
  startCheck,
  TITLE_ID,
  upload,
  type World,
} from "./harness.js";

/*
 * The API's end of the real queue: pg-boss 12 in the test database, installed by the owner role and
 * used by the API as the runtime role. What the worker does with a job is tested in the worker's
 * package (apps/worker/test/platform/ai-check.test.ts).
 *
 * The tests run in the order they are written: the first is about a database where pg-boss is not
 * installed yet, and the second installs it for the rest.
 */
const found = await findTestDatabase();

const DENIED = "42501";
const TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;
const small = (type: string) => utf8(`%PDF-1.7\n% a fictional ${type} of Demo Tea Exporters\n`);

describe.skipIf(!found.ok)("the API's check queue on pg-boss", () => {
  let world: World;
  let app: App | undefined;
  const queueErrors: string[] = [];

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
  }, 60_000);
  afterEach(async () => {
    await app?.close();
    app = undefined;
    queueErrors.length = 0;
  }, 30_000);
  afterAll(async () => {
    await world?.cleanUp();
  }, 60_000);

  const connection = () => runtimeConnection(world, found.ok ? found.url : "");
  const realQueue = () => {
    const { connectionString, options } = connection();
    return pgBossCheckQueue({
      connectionString,
      connectionOptions: options,
      onError: (reason) => queueErrors.push(reason),
    });
  };
  /** An API whose check queue is the real one, connected as the runtime role. */
  const start = async () => {
    const api = await checkApp(world, { deps: { checkQueue: realQueue() } });
    app = api.app;
    return api;
  };
  const uploadSet = async (who: SignedIn) => {
    for (const type of TYPES)
      expect((await upload(app as App, who, TITLE_ID, type, small(type))).statusCode, type).toBe(201);
  };
  const admin = <R extends Record<string, unknown>>(text: string, values?: unknown[]) =>
    world.database.admin.query<R>(text, values);
  const schemaExists = async () =>
    (await admin("select 1 from pg_namespace where nspname = 'pgboss'")).rowCount === 1;
  const jobs = async () =>
    (
      await admin<{ id: string; state: string; data: unknown; retry_limit: number; retry_count: number }>(
        "select id, state, data, retry_limit, retry_count from pgboss.job where name = 'ai-check' order by created_on",
      )
    ).rows;

  it("where pg-boss is not installed, the runtime role does not install it, and a check is refused, not lost", async () => {
    expect(await schemaExists()).toBe(false);
    const api = await start();
    const who = await exporter(api.app);
    await uploadSet(who);

    const response = await startCheck(api.app, who, TITLE_ID);
    const problem = expectProblem(response, 503, "dependency-unavailable");
    expect(problem.detail).toBe("The check could not be handed to the check worker.");
    // The check says what happened to it; nothing waits for a worker that will never hear of it.
    const { rows } = await admin<{ status: string; error_type: string | null }>(
      "select status, error_type from ai_checks order by created_at desc limit 1",
    );
    expect(rows).toEqual([{ status: "failed", error_type: "not-queued" }]);
    // The API's role made no schema, and the log holds a code, never the queue's own message.
    expect(await schemaExists()).toBe(false);
    expect(await errorCode(world.database.app.query("create schema pgboss"))).toBe(DENIED);
    expect(api.logs.text).not.toContain("pg-boss is not installed");
    expect(api.logs.text).not.toContain("postgres://");
    expect(api.logs.records().find((record) => record.msg === "the check could not be queued")).toMatchObject(
      { job: "ai-check", reason: "CheckQueueError" },
    );
    // What the queue itself reported: the class of its error, once.
    expect(queueErrors).toEqual(["Error"]);

    // pg-boss with its installer left on, as the runtime role: refused by the database.
    const { connectionString, options } = connection();
    const installer = new PgBoss({ connectionString, options, supervise: false, schedule: false });
    installer.on("error", () => undefined);
    await expect(installer.start()).rejects.toThrow(/permission denied/);
    await installer.stop({ graceful: false, close: true });
    expect(await schemaExists()).toBe(false);
  }, 60_000);

  it("the owner installs pg-boss's schema, twice with the same result, and the runtime role gets the use of it and no more", async () => {
    await installJobQueue(world.database.owner);
    const version = async () =>
      (await admin<{ version: number }>("select version from pgboss.version")).rows.map((row) => row.version);
    const first = await version();
    expect(first).toHaveLength(1);
    await installJobQueue(world.database.owner);
    expect(await version()).toEqual(first);
    // Installing left no instance of pg-boss on record and no connection of its own behind.
    expect((await admin("select 1 from pgboss.instance")).rowCount).toBe(0);

    const may = async (role: string, privilege: string) =>
      (
        await admin<{ may: boolean }>("select has_schema_privilege($1, 'pgboss', $2) as may", [
          role,
          privilege,
        ])
      ).rows[0]?.may;
    expect(await may("clearshade_app", "USAGE")).toBe(true);
    expect(await may("clearshade_app", "CREATE")).toBe(false);
    // The check worker's own role has nothing to do with the queue.
    expect(await may("clearshade_worker", "USAGE")).toBe(false);
    for (const statement of [
      "create table pgboss.planted (id int)",
      "drop table pgboss.job cascade",
      "alter table pgboss.queue add column planted int",
      "truncate pgboss.job",
      "drop schema pgboss cascade",
    ])
      expect(await errorCode(world.database.app.query(statement)), statement).toBe(DENIED);
    expect(await errorCode(world.database.worker.query("select 1 from pgboss.job"))).toBe(DENIED);
  }, 60_000);

  it("a check started through the route is a job in the queue: the check's ID and nothing else, retried twice", async () => {
    const api = await start();
    const who = await exporter(api.app);
    const response = await startCheck(api.app, who, TITLE_ID);
    expect(response.statusCode).toBe(202);
    const { checkId } = response.json<{ checkId: string }>();

    // No worker has ever started here: the API made the queue, with the job's retry settings.
    const queue = await admin(
      "select policy, retry_limit, retry_delay, retry_backoff from pgboss.queue where name = 'ai-check'",
    );
    expect(queue.rows).toEqual([
      { policy: "standard", retry_limit: 2, retry_delay: 30, retry_backoff: true },
    ]);
    // The job's own ID is the check's ID: one check, one job, whoever sends it.
    expect(await jobs()).toEqual([
      { id: checkId, state: "created", data: { checkId }, retry_limit: 2, retry_count: 0 },
    ]);
    const check = await call(api.app, { method: "GET", url: `/v1/checks/${checkId}`, headers: who.headers });
    expect(check.json<{ status: string }>().status).toBe("queued");

    // A second check is a second job; the queue is not made twice.
    const second = (await startCheck(api.app, who, TITLE_ID)).json<{ checkId: string }>();
    expect((await jobs()).map((job) => job.data)).toEqual([{ checkId }, { checkId: second.checkId }]);
    expect((await admin("select 1 from pgboss.queue where name = 'ai-check'")).rowCount).toBe(1);

    // Nothing of the documents is in the queue's tables.
    const everything = JSON.stringify((await admin("select * from pgboss.job")).rows);
    for (const quote of ["Demo Tea", "%PDF", TITLE_ID]) expect(everything, quote).not.toContain(quote);
    expect(queueErrors).toEqual([]);
  }, 60_000);

  it("an API that restarts sends to the queue that is there; a check sent twice has one job; a closed queue takes nothing", async () => {
    const before = (await jobs()).length;
    const queue = realQueue();
    const checkId = "5e7e0d1b-00c9-4000-8000-000000000001";
    await queue.enqueue(checkId);
    expect((await jobs()).length).toBe(before + 1);
    // The same check again, from this API and from another one: nothing is added, and it is no error.
    await queue.enqueue(checkId);
    const other = realQueue();
    await other.enqueue(checkId);
    await other.close?.();
    expect((await jobs()).filter((job) => job.id === checkId)).toHaveLength(1);
    expect((await jobs()).length).toBe(before + 1);
    await queue.close?.();
    await expect(queue.enqueue("5e7e0d1b-00c9-4000-8000-000000000002")).rejects.toBeInstanceOf(
      CheckQueueError,
    );
    // Closing twice is nothing, and an error of the queue never carries the connection.
    await queue.close?.();
    const error = await queue
      .enqueue("5e7e0d1b-00c9-4000-8000-000000000003")
      .catch((thrown: Error) => thrown);
    expect((error as Error).message).toBe("the check queue: not-started");
    expect((await jobs()).length).toBe(before + 1);
  }, 60_000);
});
