/*
 * The worker's jobs (DESIGN §8.5) and how they are put on the queue.
 *
 * ===========================================================================================
 * TO ADD A JOB: add one entry to the list that `jobDefinitions` returns, below. Nothing else in
 * the worker's start-up needs to change: `registerJobs` creates its queue and attaches its handler.
 * A job that runs on demand has no `everySeconds`; whoever wants it run calls
 * `queue.send("<name>", data)`.
 * ===========================================================================================
 *
 * A periodic job (issue #33, step 2). pg-boss schedules by the minute, and these run every 20
 * seconds, so each run ends by sending its own next run with a delay. The queue's policy allows
 * one queued and one active job, so runs never overlap and a second "next run" is refused; the
 * first run is sent at start-up. A periodic run that throws is logged and not retried: the next
 * run is the retry.
 */
import { deliverDueWebhooks } from "@clearshade/api/db";
import { AI_CHECK_JOB, AI_CHECK_RETRY } from "@clearshade/shared";

import type { AiCheckDeps } from "../checks/ai-check.job.js";
import { aiCheckJobHandler, type AiCheckJobLog } from "../checks/register.js";
import {
  AI_CHECK_SWEEP_JOB,
  SWEEP_EVERY_SECONDS,
  SWEEP_GRACE_SECONDS,
  sweepQueuedChecks,
} from "../checks/sweep.js";
import { runConfirmations } from "../confirmations/confirm.js";
import { runIndexer, type IndexerDeps } from "../indexer/run.js";
import { runSubmit, type Submitter } from "../submit/submit.js";
import type { Log } from "./logger.js";
import type { JobAttempt, JobQueue, QueueRetry } from "./queue.js";

export type JobDefinition = {
  /** The queue's name: `cardano-indexer`. */
  name: string;
  /** Run again this many seconds after each run ends. Left out: the job runs when it is sent. */
  everySeconds?: number;
  /** For a job that runs when it is sent: how the queue runs it again after a run that threw. */
  retry?: QueueRetry;
  run(data: unknown, attempt: JobAttempt): Promise<void>;
};

/** The AI check, when this worker is configured to run it (`checks/start.ts`). */
export type AiCheckJobDeps = {
  deps: AiCheckDeps;
  /** What the job says about each delivery. Codes and IDs only. */
  log?: (entry: AiCheckJobLog) => void;
  /** The sweep for checks that were stored and never queued. Left out: every minute, after a minute. */
  sweep?: { everySeconds?: number; graceSeconds?: number };
};

export type JobDeps = IndexerDeps & {
  confirmationDepth: number;
  pollSeconds: number;
  /** The node signed transactions are handed to. Left out, `tx-submit` is not registered. */
  submitter?: Submitter;
  /** The queue the jobs are on: a job that sends another job sends it here. */
  queue: Pick<JobQueue, "send">;
  /** Left out: this worker does not run AI checks, and neither `ai-check` nor its sweep is registered. */
  aiCheck?: AiCheckJobDeps;
  /** Left out: deliveries stay in the outbox. The feed is still the source of truth. */
  webhooks?: { masterKey: Buffer; demoMode: boolean };
};

/** How often due webhooks are sent. A receiver should see an event within a few of these. */
export const WEBHOOK_EVERY_SECONDS = 10;

/** How often signed transactions are looked for: a Pledge is valid for ten minutes, so soon. */
export const SUBMIT_EVERY_SECONDS = 5;

/** Every job of the worker. See the note at the top of this file. */
export function jobDefinitions(deps: JobDeps): JobDefinition[] {
  const { submitter, webhooks } = deps;
  return [
    {
      name: "cardano-indexer",
      everySeconds: deps.pollSeconds,
      run: async () => {
        await runIndexer(deps);
      },
    },
    {
      name: "tx-confirmations",
      everySeconds: deps.pollSeconds,
      run: async () => {
        await runConfirmations(deps);
      },
    },
    // `tx-submit`: every signed transaction of the platform's transaction service (#32) goes to the node.
    ...(submitter === undefined
      ? []
      : [
          {
            name: "tx-submit",
            everySeconds: SUBMIT_EVERY_SECONDS,
            run: async () => {
              await runSubmit({ db: deps.db, submitter, log: deps.log });
            },
          },
        ]),
    // The AI document check (#41, #42): sent by the API when an exporter starts a check. The handler
    // throws only for an error worth another attempt, and what it throws carries a code, not a text.
    ...(deps.aiCheck === undefined ? [] : [aiCheckJob(deps.aiCheck), aiCheckSweepJob(deps, deps.aiCheck)]),
    ...(webhooks === undefined ? [] : [webhookJob(deps, webhooks)]),
  ];
}

function webhookJob(deps: JobDeps, webhooks: { masterKey: Buffer; demoMode: boolean }): JobDefinition {
  return {
    name: "webhook-delivery",
    everySeconds: WEBHOOK_EVERY_SECONDS,
    run: async () => {
      await deliverDueWebhooks({
        db: deps.db,
        masterKey: webhooks.masterKey,
        demoMode: webhooks.demoMode,
        log: deps.log,
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
    },
  };
}

/**
 * Sends the job of a check that was stored and never queued (the API stopped between the two). The
 * job's ID is the check's ID, so a check that has a job is never given a second one: checks/sweep.ts.
 */
function aiCheckSweepJob(deps: JobDeps, aiCheck: AiCheckJobDeps): JobDefinition {
  return {
    name: AI_CHECK_SWEEP_JOB,
    everySeconds: aiCheck.sweep?.everySeconds ?? SWEEP_EVERY_SECONDS,
    run: async () => {
      const result = await sweepQueuedChecks({
        db: deps.db,
        queue: { send: (name, data, options) => deps.queue.send(name, data, options) },
        graceSeconds: aiCheck.sweep?.graceSeconds ?? SWEEP_GRACE_SECONDS,
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
      // Said only when there was something to do: a check without a job is worth a line.
      if (result.sent > 0)
        deps.log.warn(
          { alert: "ai-check-requeued", sent: result.sent, alreadyQueued: result.alreadyQueued },
          "checks that were stored without a job have been queued",
        );
    },
  };
}

function aiCheckJob(aiCheck: AiCheckJobDeps): JobDefinition {
  const handler = aiCheckJobHandler(aiCheck.deps, aiCheck.log);
  return {
    name: AI_CHECK_JOB,
    retry: { ...AI_CHECK_RETRY },
    run: (data, attempt) => handler({ id: attempt.id, data, retryCount: attempt.retryCount }),
  };
}

/** Creates each job's queue, attaches its handler, and sends the first run of the periodic ones. */
export async function registerJobs(queue: JobQueue, definitions: JobDefinition[], log: Log): Promise<void> {
  const names = new Set<string>();
  for (const job of definitions) {
    if (names.has(job.name)) throw new Error(`two jobs are named ${job.name}`);
    names.add(job.name);
    const periodic = job.everySeconds !== undefined;
    await queue.createQueue(job.name, periodic ? "stately" : "standard", job.retry);
    await queue.work(job.name, async (data, attempt) => {
      const started = Date.now();
      try {
        await job.run(data, attempt);
        log.info({ job: job.name, ms: Date.now() - started }, "job done");
      } catch (error) {
        log.error({ job: job.name, err: error, ms: Date.now() - started }, "job failed");
        // An on-demand job is given back to the queue, which retries it. A periodic one runs again anyway.
        if (!periodic) throw error;
      } finally {
        if (job.everySeconds !== undefined)
          await queue.send(job.name, null, { startAfterSeconds: job.everySeconds, singletonKey: job.name });
      }
    });
    if (periodic) await queue.send(job.name, null, { singletonKey: job.name });
  }
}
