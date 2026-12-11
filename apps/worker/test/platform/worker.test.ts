import type { Db } from "@clearshade/api/db";
import { describe, expect, it } from "vitest";

import { readiness } from "../../src/runtime/health.js";
import { registerJobs, type JobDefinition } from "../../src/runtime/jobs.js";
import type { JobHandler, JobQueue, QueuePolicy } from "../../src/runtime/queue.js";
import { ConfigError, loadConfig } from "../../src/runtime/config.js";
import { createLogger } from "../../src/runtime/logger.js";
import { startWorker } from "../../src/runtime/worker.js";
import { collectLog, FakeChain, TARGETS } from "./harness.js";

/** A queue in memory, with the two rules of pg-boss the worker relies on: queues are created first, and a `stately` queue holds one queued job. */
function memoryQueue() {
  const queues = new Map<
    string,
    { policy: QueuePolicy; handler?: JobHandler; queued: { data: object | null; after: number }[] }
  >();
  const sent: { name: string; after: number; accepted: boolean }[] = [];
  let running = 0;
  let stopped = false;
  const queue: JobQueue = {
    start: () => Promise.resolve(),
    createQueue: (name, policy) => {
      if (!queues.has(name)) queues.set(name, { policy, queued: [] });
      return Promise.resolve();
    },
    send: (name, data, options = {}) => {
      const target = queues.get(name);
      if (target === undefined) return Promise.reject(new Error(`queue ${name} does not exist`));
      const accepted = !(target.policy === "stately" && target.queued.length >= 1);
      sent.push({ name, after: options.startAfterSeconds ?? 0, accepted });
      if (!accepted) return Promise.resolve(null);
      target.queued.push({ data, after: options.startAfterSeconds ?? 0 });
      return Promise.resolve(`${name}-${sent.length}`);
    },
    work: (name, handler) => {
      const target = queues.get(name);
      if (target === undefined) return Promise.reject(new Error(`queue ${name} does not exist`));
      target.handler = handler;
      return Promise.resolve();
    },
    stop: async () => {
      stopped = true;
      while (running > 0) await new Promise((resolve) => setTimeout(resolve, 5));
    },
  };
  /** Runs the next queued job of a queue, as the queue would when its delay has passed. */
  async function runNext(name: string): Promise<boolean> {
    const target = queues.get(name);
    const job = target?.queued.shift();
    if (stopped || target?.handler === undefined || job === undefined) return false;
    running += 1;
    try {
      await target.handler(job.data, { id: `${name}-job`, retryCount: 0 });
    } finally {
      running -= 1;
    }
    return true;
  }
  return { queue, queues, sent, runNext };
}

const noDatabase = { execute: () => Promise.resolve([]) } as unknown as Db;

describe("jobs on the queue", () => {
  it("a periodic job runs once at start, then sends its own next run after each run, never two at once", async () => {
    const { queue, queues, sent, runNext } = memoryQueue();
    const runs: number[] = [];
    const job: JobDefinition = {
      name: "every-20",
      everySeconds: 20,
      run: () => Promise.resolve(void runs.push(runs.length)),
    };
    await registerJobs(queue, [job], collectLog());
    expect(queues.get("every-20")?.policy).toBe("stately");
    expect(sent).toEqual([{ name: "every-20", after: 0, accepted: true }]);

    expect(await runNext("every-20")).toBe(true);
    expect(await runNext("every-20")).toBe(true);
    expect(runs).toEqual([0, 1]);
    // Each run ended by sending the next one, 20 seconds later.
    expect(sent.slice(1)).toEqual([
      { name: "every-20", after: 20, accepted: true },
      { name: "every-20", after: 20, accepted: true },
    ]);
    // A second start (another process, a restart) cannot queue a second chain of runs.
    await registerJobs(queue, [job], collectLog());
    expect(sent.at(-1)).toEqual({ name: "every-20", after: 0, accepted: false });
    expect(queues.get("every-20")?.queued).toHaveLength(1);
  });

  it("a periodic job that throws is logged and still sends its next run; an on-demand job gives the error back", async () => {
    const { queue, sent, runNext } = memoryQueue();
    const log = collectLog();
    const failing: JobDefinition = {
      name: "fails",
      everySeconds: 20,
      run: () => Promise.reject(new Error("boom")),
    };
    const onDemand: JobDefinition = { name: "on-demand", run: () => Promise.reject(new Error("boom")) };
    await registerJobs(queue, [failing, onDemand], log);
    expect(await runNext("fails")).toBe(true);
    expect(sent.filter((entry) => entry.name === "fails")).toHaveLength(2);
    expect(log.lines.filter((line) => line.message === "job failed")).toMatchObject([
      { job: "fails", level: "error" },
    ]);

    // On demand: nothing is sent until someone sends it, and its failure reaches the queue, which retries.
    expect(sent.filter((entry) => entry.name === "on-demand")).toEqual([]);
    await queue.send("on-demand", { id: 1 });
    await expect(runNext("on-demand")).rejects.toThrow("boom");
  });

  it("refuses two jobs with one name", async () => {
    const { queue } = memoryQueue();
    const job: JobDefinition = { name: "same", run: () => Promise.resolve() };
    await expect(registerJobs(queue, [job, job], collectLog())).rejects.toThrow(/two jobs are named same/);
  });
});

describe("the worker", () => {
  const start = (targets = TARGETS, extraJobs: JobDefinition[] = []) => {
    const memory = memoryQueue();
    const log = collectLog();
    const chain = new FakeChain();
    return startWorker({
      db: noDatabase,
      chain,
      queue: memory.queue,
      targets,
      log,
      organisationOfKeyHash: () => Promise.resolve(null),
      confirmationDepth: 3,
      pollSeconds: 20,
      rollbackWindowBlocks: 20,
      extraJobs,
    }).then((worker) => ({ worker, log, chain, ...memory }));
  };

  it("registers the indexer and the confirmation tracker, every 20 seconds, and any job added to the list", async () => {
    const extra: JobDefinition = { name: "ai-check", run: () => Promise.resolve() };
    const { queues, sent, worker } = await start(TARGETS, [extra]);
    expect([...queues.keys()]).toEqual(["cardano-indexer", "tx-confirmations", "ai-check"]);
    expect(queues.get("cardano-indexer")?.policy).toBe("stately");
    expect(queues.get("ai-check")?.policy).toBe("standard");
    // The periodic jobs were sent their first run; the on-demand one was not.
    expect(sent.map((entry) => entry.name)).toEqual(["cardano-indexer", "tx-confirmations"]);
    await worker.stop();
  });

  it("with no title validator deployed: says so once in the log and in /readyz, and indexes the registry only", async () => {
    const { worker, log, runNext, chain } = await start({ ...TARGETS, title: null });
    const said = () => log.lines.filter((line) => line.alert === "title-not-deployed");
    expect(said()).toHaveLength(1);
    expect(said()[0]?.message).toMatch(/registry only/);

    await runNext("cardano-indexer");
    await runNext("cardano-indexer");
    expect(said()).toHaveLength(1);
    // The title policy was never asked about.
    expect(chain.asked.policyAssets ?? 0).toBe(0);
    expect(chain.asked.scriptUtxos ?? 0).toBe(2);

    const ready = await readiness(worker.readiness);
    expect(ready).toMatchObject({
      status: 200,
      body: {
        status: "ready",
        indexer: { registry: "indexing", titles: "not-deployed", lastRegistryOutcome: "not-found" },
      },
    });
    expect(ready.body.indexer.lastRunAt).not.toBeNull();
    await worker.stop();
  });

  it("with the title validator deployed: no such line, and /readyz says titles are indexed", async () => {
    const { worker, log } = await start(TARGETS);
    expect(log.alerts()).toEqual([]);
    expect((await readiness(worker.readiness)).body.indexer).toMatchObject({
      titles: "indexing",
      lastRunAt: null,
    });
    await worker.stop();
  });

  it("is not ready when the database does not answer, and not after it was told to stop", async () => {
    const { worker } = await start();
    const broken = { ...worker.readiness, database: () => Promise.reject(new Error("down")) };
    expect(await readiness(broken)).toMatchObject({
      status: 503,
      body: { status: "not-ready", checks: { database: "failed" } },
    });
    await worker.stop();
    expect(await readiness(worker.readiness)).toMatchObject({
      status: 503,
      body: { checks: { shutdown: "stopping", queue: "not-started" } },
    });
  });

  it("lets a job that is running finish before stop returns", async () => {
    let finished = false;
    let release = (): void => undefined;
    const slow: JobDefinition = {
      name: "slow",
      everySeconds: 20,
      run: () =>
        new Promise<void>((resolve) => {
          release = () => {
            finished = true;
            resolve();
          };
        }),
    };
    const { worker, runNext } = await start(TARGETS, [slow]);
    const running = runNext("slow");
    const stopping = worker.stop();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stopped).toBe(false);
    release();
    await running;
    await stopping;
    expect(finished).toBe(true);
  });
});

describe("the worker's configuration", () => {
  const env = { DATABASE_URL: "postgres://clearshade_app:a-password-of-the-tests@127.0.0.1:5432/clearshade" };

  it("has the issue's defaults", () => {
    expect(loadConfig(env)).toMatchObject({
      network: "preprod",
      confirmationDepth: 3,
      pollSeconds: 20,
      rollbackWindowBlocks: 20,
      koiosUrl: "https://preprod.koios.rest/api/v1",
      koiosApiToken: undefined,
      healthHost: "127.0.0.1",
    });
    expect(
      loadConfig({ ...env, KOIOS_API_TOKEN: "", POLL_SECONDS: "30", CONFIRMATION_DEPTH: "5" }),
    ).toMatchObject({
      koiosApiToken: undefined,
      pollSeconds: 30,
      confirmationDepth: 5,
    });
    expect(loadConfig(env).custodyMasterKey).toBeUndefined();
    expect(loadConfig(env).demoMode).toBe(false);
  });

  it("reads a webhook key as 32 bytes and never prints a wrong one", () => {
    const key = Buffer.alloc(32, 7).toString("base64");
    expect(loadConfig({ ...env, CUSTODY_MASTER_KEY: key, DEMO_MODE: "true" }).custodyMasterKey?.length).toBe(
      32,
    );
    expect(loadConfig({ ...env, CUSTODY_MASTER_KEY: key, DEMO_MODE: "true" }).demoMode).toBe(true);
    const wrong = "not-a-webhook-key";
    expect(() => loadConfig({ ...env, CUSTODY_MASTER_KEY: wrong })).toThrow(ConfigError);
    try {
      loadConfig({ ...env, CUSTODY_MASTER_KEY: wrong });
    } catch (error) {
      expect((error as Error).message).not.toContain(wrong);
    }
  });

  it("names what is wrong and never prints a value", () => {
    const problems = (bad: Record<string, string | undefined>) => {
      try {
        loadConfig({ ...env, ...bad });
        return "accepted";
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        const message = (error as Error).message;
        for (const value of Object.values({ ...env, ...bad }))
          if (value) expect(message).not.toContain(value);
        return (error as ConfigError).problems.map((problem) => problem.variable).join(",");
      }
    };
    expect(problems({ DATABASE_URL: undefined })).toBe("DATABASE_URL");
    expect(problems({ DATABASE_URL: "mysql://somewhere/database" })).toBe("DATABASE_URL");
    expect(problems({ CARDANO_NETWORK: "mainnet" })).toBe("CARDANO_NETWORK");
    expect(problems({ KOIOS_URL: "https://api.koios.rest/api/v1" })).toBe("KOIOS_URL");
    expect(problems({ KOIOS_URL: "http://preprod.koios.rest/api/v1" })).toBe("KOIOS_URL");
    expect(problems({ KOIOS_URL: "https://someone:a-secret-of-the-tests@preprod.koios.rest/api/v1" })).toBe(
      "KOIOS_URL",
    );
    expect(problems({ CONFIRMATION_DEPTH: "0" })).toBe("CONFIRMATION_DEPTH");
    expect(problems({ POLL_SECONDS: "1" })).toBe("POLL_SECONDS");
    expect(problems({ ROLLBACK_WINDOW_BLOCKS: "many" })).toBe("ROLLBACK_WINDOW_BLOCKS");
    expect(problems({ WORKER_HEALTH_PORT: "70000" })).toBe("WORKER_HEALTH_PORT");
  });
});

describe("the worker's log", () => {
  it("writes a database error without its message, query or parameters, as the API does", () => {
    const lines: string[] = [];
    const log = createLogger("info", { write: (line) => lines.push(line) });
    const cause = Object.assign(new Error('duplicate key value violates unique constraint "events_pkey"'), {
      name: "DatabaseError",
      code: "23505",
      severity: "ERROR",
      detail: "Key (id)=(RECOGNISABLE-VALUE-0002) already exists.",
      constraint: "events_pkey",
      table: "events",
    });
    const error = Object.assign(
      new Error("Failed query: insert into events values ($1)\nparams: RECOGNISABLE-VALUE-0002", { cause }),
      {
        name: "DrizzleQueryError",
        query: "insert into events values ($1)",
        params: ["RECOGNISABLE-VALUE-0002"],
      },
    );
    log.error({ err: error, job: "cardano-indexer", token: "a-token-of-the-tests" }, "job failed");
    const text = lines.join("");
    expect(text).not.toContain("RECOGNISABLE");
    expect(text).not.toMatch(/insert into|Failed query|already exists|a-token-of-the-tests/);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
      service: "worker",
      job: "cardano-indexer",
      token: "[redacted]",
      err: { database: true, cause: { code: "23505", constraint: "events_pkey", table: "events" } },
    });
  });
});
