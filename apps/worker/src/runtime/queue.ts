/*
 * The job queue, as the worker uses it, and its pg-boss implementation (issue #33, steps 1 and 2).
 *
 * pg-boss 12.41.0, pinned exactly. Read from the installed package's type files, not from memory:
 *   - a queue must be created before it is used: `createQueue(name, { policy })`;
 *   - `send(name, data, { startAfter, singletonKey })`: `startAfter` in seconds delays a job;
 *   - the queue policy `stately` allows one queued and one active job, which is what a job that
 *     ends by sending its own next run needs (a second "next run" is refused: `send` gives null);
 *   - `work(name, options, handler)` gives the handler a list of jobs (one here);
 *   - `stop({ graceful: true, timeout })` stops taking jobs and waits for the ones running.
 *
 * The rest of the worker sees only `JobQueue`, so tests can pass a queue of their own.
 */
import { PgBoss } from "pg-boss";

import type { Log } from "./logger.js";

export type QueuePolicy = "standard" | "stately";

export type JobHandler = (data: unknown) => Promise<void>;

export type JobQueue = {
  start(): Promise<void>;
  createQueue(name: string, policy: QueuePolicy): Promise<void>;
  /** Queues a job. Null when the queue's policy refused it (one is queued already). */
  send(
    name: string,
    data: object | null,
    options?: { startAfterSeconds?: number; singletonKey?: string },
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
    schema: options.schema ?? "pgboss",
    // The worker runs each job itself, one at a time; a small pool is enough.
    max: 4,
  });
  boss.on("error", (error: unknown) => options.log.error({ err: error }, "the job queue reported an error"));

  return {
    async start() {
      await boss.start();
    },
    async createQueue(name, policy) {
      // Asked first, so that a restart does not try to create what is there.
      if ((await boss.getQueue(name)) === null) await boss.createQueue(name, { policy });
    },
    send(name, data, send = {}) {
      return boss.send(name, data, {
        ...(send.startAfterSeconds === undefined ? {} : { startAfter: send.startAfterSeconds }),
        ...(send.singletonKey === undefined ? {} : { singletonKey: send.singletonKey }),
      });
    },
    async work(name, handler) {
      await boss.work<unknown>(
        name,
        { pollingIntervalSeconds: options.pollingIntervalSeconds ?? 2, batchSize: 1 },
        async (jobs) => {
          for (const job of jobs) await handler(job.data);
        },
      );
    },
    async stop({ timeoutMs }) {
      await boss.stop({ graceful: true, timeout: timeoutMs, close: true });
    },
  };
}
