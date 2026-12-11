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
import { runConfirmations } from "../confirmations/confirm.js";
import { runIndexer, type IndexerDeps } from "../indexer/run.js";
import { runSubmit, type Submitter } from "../submit/submit.js";
import type { Log } from "./logger.js";
import type { JobQueue } from "./queue.js";

export type JobDefinition = {
  /** The queue's name: `cardano-indexer`. */
  name: string;
  /** Run again this many seconds after each run ends. Left out: the job runs when it is sent. */
  everySeconds?: number;
  run(data: unknown): Promise<void>;
};

export type JobDeps = IndexerDeps & {
  confirmationDepth: number;
  pollSeconds: number;
  /** The node signed transactions are handed to. Left out, `tx-submit` is not registered. */
  submitter?: Submitter;
};

/** How often signed transactions are looked for: a Pledge is valid for ten minutes, so soon. */
export const SUBMIT_EVERY_SECONDS = 5;

/** Every job of the worker. See the note at the top of this file. */
export function jobDefinitions(deps: JobDeps): JobDefinition[] {
  const { submitter } = deps;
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
    // The AI check's job (`ai-check`, on demand) goes here.
  ];
}

/** Creates each job's queue, attaches its handler, and sends the first run of the periodic ones. */
export async function registerJobs(queue: JobQueue, definitions: JobDefinition[], log: Log): Promise<void> {
  const names = new Set<string>();
  for (const job of definitions) {
    if (names.has(job.name)) throw new Error(`two jobs are named ${job.name}`);
    names.add(job.name);
    const periodic = job.everySeconds !== undefined;
    await queue.createQueue(job.name, periodic ? "stately" : "standard");
    await queue.work(job.name, async (data) => {
      const started = Date.now();
      try {
        await job.run(data);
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
