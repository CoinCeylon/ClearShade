import { AI_CHECK_JOB, AI_CHECK_RETRY } from "@clearshade/shared";
import { describe, expect, it, vi } from "vitest";

import { ModelCallError } from "../../src/checks/extract.js";
import type { AiCheckJobLog } from "../../src/checks/register.js";
import { ConfigError, loadConfig } from "../../src/runtime/config.js";
import { jobDefinitions, registerJobs, WEBHOOK_EVERY_SECONDS, type JobDeps } from "../../src/runtime/jobs.js";
import type { JobAttempt, JobHandler, JobQueue, QueuePolicy, QueueRetry } from "../../src/runtime/queue.js";
import { collectLog } from "../platform/harness.js";
import { CHECK_ID, consistentFiles, consistentModel, setUp } from "./extraction-fixtures.js";
import { paintUnhurried, SLOW_MACHINE_MS } from "./slow-machine.js";

// One test here runs a whole check, which paints pages: see slow-machine.ts.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS });

/*
 * The `ai-check` job in the worker's own list of jobs (src/runtime/jobs.ts). The queue is a few
 * lines in memory and the model is the fake; the job on real pg-boss is in
 * test/platform/ai-check.test.ts.
 */

/** What the indexer and the confirmation tracker need. Neither runs here. */
const platform = {
  db: {},
  chain: {},
  targets: { network: "preprod", registry: null, title: null },
  log: collectLog(),
  rollbackWindowBlocks: 20,
  organisationOfKeyHash: () => Promise.resolve(null),
  confirmationDepth: 3,
  pollSeconds: 20,
  queue: { send: () => Promise.resolve(null) },
} as unknown as JobDeps;

/** A queue that keeps how each queue was created and its handler, and delivers when asked. */
function memoryQueue() {
  const created: { name: string; policy: QueuePolicy; retry: QueueRetry | undefined }[] = [];
  const handlers = new Map<string, JobHandler>();
  const queue: JobQueue = {
    start: () => Promise.resolve(),
    createQueue: (name, policy, retry) => {
      created.push({ name, policy, retry });
      return Promise.resolve();
    },
    send: () => Promise.resolve("sent"),
    work: (name, handler) => {
      handlers.set(name, handler);
      return Promise.resolve();
    },
    stop: () => Promise.resolve(),
  };
  const deliver = (name: string, data: unknown, attempt: JobAttempt) => {
    const handler = handlers.get(name);
    if (handler === undefined) throw new Error(`no handler for ${name}`);
    return handler(data, attempt);
  };
  return { queue, created, deliver };
}

const check = (model = consistentModel()) => {
  const made = setUp(consistentFiles(), model);
  made.deps.paintPage = paintUnhurried;
  const jobLog: AiCheckJobLog[] = [];
  return { ...made, jobLog, aiCheck: { deps: made.deps, log: (entry: AiCheckJobLog) => jobLog.push(entry) } };
};

describe("`ai-check` in the worker's list of jobs", () => {
  it("is not registered by a worker that was not given the check", () => {
    expect(jobDefinitions(platform).map((job) => job.name)).toEqual(["cardano-indexer", "tx-confirmations"]);
  });

  it("sends webhooks every 10 seconds when it was given the key", () => {
    const jobs = jobDefinitions({
      ...platform,
      webhooks: { masterKey: Buffer.alloc(32, 3), demoMode: false },
    });
    expect(jobs.map((job) => job.name)).toEqual(["cardano-indexer", "tx-confirmations", "webhook-delivery"]);
    expect(jobs.find((job) => job.name === "webhook-delivery")?.everySeconds).toBe(WEBHOOK_EVERY_SECONDS);
  });

  it("is an on-demand job with the queue's retry settings: twice more, from 30 seconds, doubling", () => {
    const { aiCheck } = check();
    const jobs = jobDefinitions({ ...platform, aiCheck });
    expect(jobs.map((job) => job.name)).toEqual([
      "cardano-indexer",
      "tx-confirmations",
      "ai-check",
      "ai-check-sweep",
    ]);
    const job = jobs.find((entry) => entry.name === AI_CHECK_JOB);
    expect(job?.everySeconds).toBeUndefined();
    expect(job?.retry).toEqual({ retryLimit: 2, retryDelaySeconds: 30, retryBackoff: true });
    expect(job?.retry).toEqual({ ...AI_CHECK_RETRY });
  });

  it("gets a queue of its own with those settings; the periodic jobs get none", async () => {
    const { aiCheck } = check();
    const { queue, created } = memoryQueue();
    await registerJobs(queue, jobDefinitions({ ...platform, aiCheck }), collectLog());
    expect(created).toEqual([
      { name: "cardano-indexer", policy: "stately", retry: undefined },
      { name: "tx-confirmations", policy: "stately", retry: undefined },
      {
        name: "ai-check",
        policy: "standard",
        retry: { retryLimit: 2, retryDelaySeconds: 30, retryBackoff: true },
      },
      // The sweep runs every minute, one run at a time, like the other periodic jobs.
      { name: "ai-check-sweep", policy: "stately", retry: undefined },
    ]);
    const sweep = jobDefinitions({ ...platform, aiCheck }).find((job) => job.name === "ai-check-sweep");
    expect(sweep?.everySeconds).toBe(60);
    expect(
      jobDefinitions({ ...platform, aiCheck: { ...aiCheck, sweep: { everySeconds: 5 } } }).find(
        (job) => job.name === "ai-check-sweep",
      )?.everySeconds,
    ).toBe(5);
  });

  it("runs the check a delivered job names, and the runtime logs the job by name and nothing of the check", async () => {
    const { aiCheck, store, jobLog } = check();
    const { queue, deliver } = memoryQueue();
    const log = collectLog();
    await registerJobs(queue, jobDefinitions({ ...platform, aiCheck }), log);
    await deliver("ai-check", { checkId: CHECK_ID }, { id: "job-1", retryCount: 0 });
    expect(store.statusesOf(CHECK_ID).at(-1)).toBe("completed");
    expect(jobLog).toEqual([
      { event: "ai-check.job.done", jobId: "job-1", checkId: CHECK_ID, result: "completed" },
    ]);
    const lines = log.lines.filter((line) => line.job === "ai-check");
    expect(lines.map((line) => line.message)).toEqual(["job done"]);
    expect(Object.keys(lines[0] ?? {}).sort()).toEqual(["job", "level", "message", "ms"]);
  });

  it("is told which delivery is the last: a transient failure is thrown to the queue each time, and fails the check on the third", async () => {
    const model = consistentModel().set("lc-terms.pdf", () => {
      throw new ModelCallError(true, "overloaded_error", 529);
    });
    const { aiCheck, store, jobLog } = check(model);
    const { queue, deliver } = memoryQueue();
    const log = collectLog();
    await registerJobs(queue, jobDefinitions({ ...platform, aiCheck }), log);

    for (const retryCount of [0, 1, 2]) {
      await expect(deliver("ai-check", { checkId: CHECK_ID }, { id: "job-1", retryCount })).rejects.toThrow(
        `ai-check ${CHECK_ID}: overloaded_error`,
      );
      expect(jobLog.at(-1)).toMatchObject({ event: "ai-check.job.retry", lastAttempt: retryCount === 2 });
      expect(store.failureOf(CHECK_ID)).toBe(retryCount === 2 ? "overloaded_error" : undefined);
    }
    // What the runtime logs of a failed run: the job's name and an error that holds a code.
    const failed = log.lines.filter((line) => line.message === "job failed");
    expect(failed).toHaveLength(3);
    expect((failed[0]?.err as Error).message).toBe(`ai-check ${CHECK_ID}: overloaded_error`);
  });

  it("drops a job that is not a check without throwing, so the queue does not run it again", async () => {
    const { aiCheck, jobLog } = check();
    const { queue, deliver } = memoryQueue();
    await registerJobs(queue, jobDefinitions({ ...platform, aiCheck }), collectLog());
    await expect(
      deliver("ai-check", { checkId: "not-a-check" }, { id: "job-2", retryCount: 0 }),
    ).resolves.toBeUndefined();
    expect(jobLog).toEqual([{ event: "ai-check.job.refused", jobId: "job-2", reason: "bad-payload" }]);
  });
});

describe("the worker's setting for the check's own connection", () => {
  // Made-up addresses of a database that does not exist.
  const env = { DATABASE_URL: "postgres://app@db.invalid/clearshade" };

  it("is `WORKER_DATABASE_URL`; left out or empty, the worker runs no checks", () => {
    expect(loadConfig(env).checkDatabaseUrl).toBeUndefined();
    expect(loadConfig({ ...env, WORKER_DATABASE_URL: "" }).checkDatabaseUrl).toBeUndefined();
    expect(
      loadConfig({ ...env, WORKER_DATABASE_URL: "postgres://check@db.invalid/clearshade" }).checkDatabaseUrl,
    ).toBe("postgres://check@db.invalid/clearshade");
  });

  it("must be a PostgreSQL address: anything else stops the worker with the setting's name and not its value", () => {
    for (const value of ["mysql://check@db.invalid/clearshade", "db.invalid"]) {
      let thrown: unknown;
      try {
        loadConfig({ ...env, WORKER_DATABASE_URL: value });
      } catch (error) {
        thrown = error;
      }
      expect(thrown, value).toBeInstanceOf(ConfigError);
      expect((thrown as ConfigError).problems.map((problem) => problem.variable)).toEqual([
        "WORKER_DATABASE_URL",
      ]);
      expect((thrown as Error).message).not.toContain(value);
    }
  });
});
