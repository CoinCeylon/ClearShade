import { installJobQueue } from "@clearshade/api/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runIndexer } from "../../src/indexer/run.js";
import type { JobDefinition } from "../../src/runtime/jobs.js";
import { pgBossQueue } from "../../src/runtime/queue.js";
import { startWorker } from "../../src/runtime/worker.js";
import {
  collectLog,
  FakeChain,
  findDatabase,
  hex,
  organisationOfKeyHash,
  TARGETS,
  TITLE_ADDRESS,
  titleDatum,
  token,
  workerDatabase,
  type WorkerDatabase,
} from "./harness.js";

const found = await findDatabase();

/*
 * The real queue: pg-boss 12 in the test database, with the worker's own start and stop. This is
 * where the option names read from pg-boss's type files are shown to work: a queue is created,
 * a job is sent and run, a job that is running finishes before stop returns.
 *
 * The owner role installs pg-boss's schema, as `db:migrate` does; the worker runs as the runtime
 * role, which may not create a schema. pg-boss polls for jobs every second or so, which takes
 * several seconds in all: each test has its own limit.
 */
describe.skipIf(!found.ok)("the worker on pg-boss", () => {
  let base: WorkerDatabase;
  const titleId = hex(0xd7, 32);

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
    await base.issueTitle(titleId, "DEMO 000301");
    // pg-boss's schema is installed by the owner; the role the worker runs as only uses it.
    await installJobQueue(base.database.owner);
  }, 60_000);
  afterAll(async () => {
    await base?.drop();
  }, 60_000);

  const connectionString = () => {
    const url = new URL(found.ok ? found.url : "postgres://unused/unused");
    url.pathname = `/${base.database.name}`;
    url.searchParams.set("options", "-c role=clearshade_app");
    return url.href;
  };
  const start = (chain: FakeChain, extraJobs: JobDefinition[], log = collectLog(), titles = true) =>
    startWorker({
      db: base.db,
      chain,
      queue: pgBossQueue({ connectionString: connectionString(), log, pollingIntervalSeconds: 0.5 }),
      targets: { ...TARGETS, registry: null, ...(titles ? {} : { title: null }) },
      log,
      organisationOfKeyHash: organisationOfKeyHash(base.org),
      confirmationDepth: 3,
      pollSeconds: 20,
      rollbackWindowBlocks: 20,
      extraJobs,
    });

  it("runs the indexer from the queue, and a job in flight finishes before stop returns; a restart repeats nothing", async () => {
    const chain = new FakeChain();
    chain.addBlock({ outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: titleDatum() }] });

    // A job that takes a while, standing for a run that is in the middle of its work.
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    let finished = false;
    const slow: JobDefinition = {
      name: "slow-job-of-the-test",
      everySeconds: 3600,
      run: async () => {
        started();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        // It still writes after stop was asked for: the pool is open until the queue has stopped.
        await runIndexer({
          db: base.db,
          chain,
          targets: { ...TARGETS, registry: null },
          log: collectLog(),
          rollbackWindowBlocks: 20,
          organisationOfKeyHash: organisationOfKeyHash(base.org),
        });
        finished = true;
      },
    };

    // The worker's own indexer has nothing to index here, so that the slow job alone writes.
    const worker = await start(chain, [slow], collectLog(), false);
    await running;
    expect(finished).toBe(false);
    await worker.stop({ timeoutMs: 20_000 });
    // stop() returned only after the job had finished.
    expect(finished).toBe(true);

    const feed = await base.feed();
    expect(feed.map((event) => [event.audience, event.type])).toEqual([
      ["carrier", "title.issued"],
      ["exporter", "title.issued"],
    ]);

    // A restart: the worker's own indexer job runs from the queue and finds nothing to add.
    const log = collectLog();
    const again = await start(chain, [], log);
    await expect
      .poll(() => log.lines.some((line) => line.message === "job done" && line.job === "cardano-indexer"), {
        timeout: 20_000,
        interval: 200,
      })
      .toBe(true);
    await again.stop({ timeoutMs: 20_000 });
    expect(await base.feed()).toEqual(feed);
    const events = await base.database.admin.query("select 1 from title_events where title_id = $1", [
      titleId,
    ]);
    expect(events.rowCount).toBe(1);
  }, 90_000);
});
