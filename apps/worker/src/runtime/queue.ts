/*
 * The job queue, as the worker uses it, and its pg-boss implementation (issue #33, steps 1 and 2).
 *
 * pg-boss 12.41.0, pinned exactly. Read from the installed package's type files, not from memory:
 *   - a queue must be created before it is used: `createQueue(name, { policy })`;
 *   - `send(name, data, { startAfter, singletonKey, id })`: `startAfter` in seconds delays a job;
 *     `id` names the job, and a queue holds one job for one ID: sending an ID that is taken does
 *     nothing and gives null (the insert is `ON CONFLICT DO NOTHING` on the job's primary key);
 *   - the queue policy `stately` allows one queued and one active job, which is what a job that
 *     ends by sending its own next run needs (a second "next run" is refused: `send` gives null);
 *   - `work(name, options, handler)` gives the handler a list of jobs (one here); each job has
 *     its `id` and its `retryCount`, which is 0 on the first run and one more on each run after;
 *   - a queue's `retryLimit`, `retryDelay` (seconds) and `retryBackoff` say how a job whose
 *     handler threw is run again;
 *   - `stop({ graceful: true, timeout })` stops taking jobs and waits for the ones running;
 *   - with `migrate: false` pg-boss checks that its schema is installed and never changes it. The
 *     role that runs migrations installs it (`installJobQueue` of @clearshade/api/db, in
 *     `db:migrate`); the role the worker runs as may not create a schema.
 *
 * The rest of the worker sees only `JobQueue`, so tests can pass a queue of their own.
 */
import { RUNTIME_QUEUE_OPTIONS } from "@clearshade/api/db";
import { PgBoss } from "pg-boss";

import type { Log } from "./logger.js";

export type QueuePolicy = "standard" | "stately";

/** Which run of a job this is: the job's ID, and how many runs of it came before. */
export type JobAttempt = { id: string; retryCount: number };

export type JobHandler = (data: unknown, attempt: JobAttempt) => Promise<void>;

/** How a queue runs a job again after its handler threw. Left out: pg-boss's own settings. */
export type QueueRetry = { retryLimit: number; retryDelaySeconds: number; retryBackoff: boolean };

export type JobQueue = {
  start(): Promise<void>;
  createQueue(name: string, policy: QueuePolicy, retry?: QueueRetry): Promise<void>;
  /**
   * Queues a job. Null when the queue's policy refused it (one is queued already), or when a job
   * with the given `id` exists in the queue already, in whatever state.
   */
  send(
    name: string,
    data: object | null,
    options?: { startAfterSeconds?: number; singletonKey?: string; id?: string },
  ): Promise<string | null>;
  /** Runs the handler for each job of the queue, one at a time. */
  work(name: string, handler: JobHandler): Promise<void>;
  /** Stops taking jobs, lets the ones running finish (up to the timeout), and closes its connections. */
  stop(options: { timeoutMs: number }): Promise<void>;
};

export type PgBossQueueOptions = {
  connectionString: string;
  log: Log;
  /** The schema pg-boss keeps its tables in. Default `pgboss`. */
  schema?: string;
  /** How often an idle worker looks for a job, in seconds. Default 2. */
  pollingIntervalSeconds?: number;
};

export function pgBossQueue(options: PgBossQueueOptions): JobQueue {
  const boss = new PgBoss({
    connectionString: options.connectionString,
    ...RUNTIME_QUEUE_OPTIONS,
    ...(options.schema === undefined ? {} : { schema: options.schema }),
    // The worker runs each job itself, one at a time; a small pool is enough.
    max: 4,
  });
  boss.on("error", (error: unknown) => options.log.error({ err: error }, "the job queue reported an error"));

  return {
    async start() {
      await boss.start();
    },
    async createQueue(name, policy, retry) {
      // Asked first, so that a restart does not try to create what is there.
      if ((await boss.getQueue(name)) === null)
        await boss.createQueue(name, {
          policy,
          ...(retry === undefined
            ? {}
            : {
                retryLimit: retry.retryLimit,
                retryDelay: retry.retryDelaySeconds,
                retryBackoff: retry.retryBackoff,
              }),
        });
    },
    send(name, data, send = {}) {
      return boss.send(name, data, {
        ...(send.startAfterSeconds === undefined ? {} : { startAfter: send.startAfterSeconds }),
        ...(send.singletonKey === undefined ? {} : { singletonKey: send.singletonKey }),
        ...(send.id === undefined ? {} : { id: send.id }),
      });
    },
    async work(name, handler) {
      await boss.work<unknown>(
        name,
        { pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2, batchSize: 1 },
        async (jobs) => {
          for (const job of jobs) await handler(job.data, { id: job.id, retryCount: job.retryCount });
        },
      );
    },
    async stop({ timeoutMs }) {
      await boss.stop({ graceful: true, timeout: timeoutMs, close: true });
    },
  };
}
