/*
 * The API's end of the job queue (#41 step 2, #33): it sends the `ai-check` job, and nothing more.
 * The worker (apps/worker/src/runtime) is what takes the job and runs it.
 *
 * pg-boss 12.41.0, as read in the installed package:
 *   - with `migrate: false` an instance checks that pg-boss's schema is installed and refuses to
 *     start without it (the owner installs it: db/job-queue.ts). It never changes the schema;
 *   - a queue must exist before a job is sent to it: `createQueue` is a row in pg-boss's `queue`
 *     table, with the queue's retry settings, and does nothing if the queue is there already. The
 *     worker creates the same queue when it starts; whichever of the two comes first makes it;
 *   - `send(name, data, { id })` names the job. A queue holds one job for one ID: sending an ID
 *     that is taken does nothing and gives null (the insert is `ON CONFLICT DO NOTHING` on the
 *     job's primary key).
 *
 * The job's ID is the check's ID. One check therefore has at most one job, whoever sends it: this
 * API, the same request sent again, or the worker's sweep for checks that were stored and never
 * queued (apps/worker/src/checks/sweep.ts). A send that finds the job there already has nothing
 * left to do, and is not an error.
 *
 * The queue is started at the first check, not when the API starts, so an API whose queue is not
 * installed yet still serves everything else. A start that fails is tried again at the next check.
 */
import { AI_CHECK_JOB, AI_CHECK_RETRY } from "@clearshade/shared";
import { PgBoss } from "pg-boss";

import { databaseErrorCode } from "../db/cli.js";
import { RUNTIME_QUEUE_OPTIONS } from "../db/job-queue.js";
import type { CheckQueue } from "./ports.js";

export type PgBossCheckQueueOptions = {
  /** The runtime role's connection (`DATABASE_URL`). */
  connectionString: string;
  /** Options for the server on connect. Tests use it to act as the runtime role. */
  connectionOptions?: string;
  /** Told the code or the class of an error the queue reported between calls. Never its message. */
  onError?: (reason: string) => void;
};

/** The queue could not take a job. The message is fixed: a queue's own error can hold a connection string. */
export class CheckQueueError extends Error {
  override readonly name = "CheckQueueError";
  constructor(readonly reason: "not-started") {
    super(`the check queue: ${reason}`);
  }
}

const reasonOf = (error: unknown): string =>
  databaseErrorCode(error) ?? (error instanceof Error ? error.name : "unknown");

export function pgBossCheckQueue(options: PgBossCheckQueueOptions): CheckQueue {
  const boss = new PgBoss({
    connectionString: options.connectionString,
    ...(options.connectionOptions === undefined ? {} : { options: options.connectionOptions }),
    application_name: "clearshade-api-queue",
    ...RUNTIME_QUEUE_OPTIONS,
    // This instance only sends: the worker's instance does the queue's clean-up and schedules.
    supervise: false,
    schedule: false,
    max: 2,
  });
  // Without a listener, an error on an idle connection would end the process.
  boss.on("error", (error: unknown) => options.onError?.(reasonOf(error)));

  let ready: Promise<void> | undefined;
  let closed = false;
  const start = async (): Promise<void> => {
    await boss.start();
    if ((await boss.getQueue(AI_CHECK_JOB)) === null)
      await boss.createQueue(AI_CHECK_JOB, {
        policy: "standard",
        retryLimit: AI_CHECK_RETRY.retryLimit,
        retryDelay: AI_CHECK_RETRY.retryDelaySeconds,
        retryBackoff: AI_CHECK_RETRY.retryBackoff,
      });
  };

  return {
    async enqueue(checkId) {
      if (closed) throw new CheckQueueError("not-started");
      ready ??= start();
      try {
        await ready;
      } catch (error) {
        // Not kept: the next check tries to start the queue again.
        ready = undefined;
        options.onError?.(reasonOf(error));
        throw new CheckQueueError("not-started");
      }
      // The job carries the check's ID and nothing of the documents, and is named by it. Null means
      // the check has its job already, which is what was wanted.
      await boss.send(AI_CHECK_JOB, { checkId }, { id: checkId });
    },
    async close() {
      if (closed) return;
      closed = true;
      const started = ready;
      ready = undefined;
      // A start in flight is let finish first, so that its connections are closed too.
      await started?.catch(() => undefined);
      await boss.stop({ graceful: false, close: true });
    },
  };
}
