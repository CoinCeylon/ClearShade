/**
 * The `ai-check` job on a queue (DESIGN §8.5; issue #41, steps 2 and 9).
 *
 * The queue is pg-boss, in the worker's runtime: `aiCheckJobHandler` is what
 * `src/runtime/jobs.ts` puts in its list of jobs. `registerAiCheckJob` is the same handler on a
 * queue of the smallest kind, which the tests use.
 */
import { AI_CHECK_JOB, AI_CHECK_RETRY, AiCheckJobData } from "@clearshade/shared";

import { AiCheckRetry, runAiCheck, type AiCheckDeps, type AiCheckResult } from "./ai-check.job.js";
import { CheckNotFound } from "./store.js";

/** One delivery of a job: what it carries, and how many times it was tried before this one. */
export type QueuedJob = { id: string; data: unknown; retryCount: number };

/** How a job is retried when its handler throws. */
export type RetryOptions = { retryLimit: number; retryDelaySeconds: number; retryBackoff: boolean };

/** The little of a job queue the check worker uses. A handler that throws is run again by the queue. */
export interface JobQueue {
  work(name: string, options: RetryOptions, handler: (job: QueuedJob) => Promise<void>): Promise<void>;
}

/** What the worker says about a job, apart from what the job itself logs. Never a document's text. */
export type AiCheckJobLog =
  | { event: "ai-check.job.refused"; jobId: string; reason: "bad-payload" | "no-such-check" }
  | { event: "ai-check.job.done"; jobId: string; checkId: string; result: AiCheckResult["status"] }
  | { event: "ai-check.job.retry"; jobId: string; checkId: string; errorType: string; lastAttempt: boolean };

/**
 * Registers the handler of `ai-check`. The queue runs a job at most `1 + retryLimit` times; on the
 * last of them the job is told so, and a transient error then marks the check `failed` as well.
 *
 * A job whose payload is not a check ID, or names a check that does not exist, is dropped, not
 * retried: it will never be one. A check that failed for good returns normally, so the queue does not
 * run it again. Only `AiCheckRetry` is thrown
 * to the queue, and it carries an error type and nothing else.
 */
export function aiCheckJobHandler(
  deps: AiCheckDeps,
  log: (entry: AiCheckJobLog) => void = () => undefined,
): (job: QueuedJob) => Promise<void> {
  return async (job) => {
    const data = AiCheckJobData.safeParse(job.data);
    if (!data.success) {
      log({ event: "ai-check.job.refused", jobId: job.id, reason: "bad-payload" });
      return;
    }
    const { checkId } = data.data;
    const lastAttempt = Number.isSafeInteger(job.retryCount) && job.retryCount >= AI_CHECK_RETRY.retryLimit;
    try {
      const result = await runAiCheck(deps, { checkId, lastAttempt });
      log({ event: "ai-check.job.done", jobId: job.id, checkId, result: result.status });
    } catch (error) {
      if (error instanceof AiCheckRetry) {
        log({ event: "ai-check.job.retry", jobId: job.id, checkId, errorType: error.errorType, lastAttempt });
        throw error;
      }
      if (error instanceof CheckNotFound) {
        log({ event: "ai-check.job.refused", jobId: job.id, reason: "no-such-check" });
        return;
      }
      // `runAiCheck` throws nothing else. If it ever does, the queue gets a message of ours, not the error's.
      log({
        event: "ai-check.job.retry",
        jobId: job.id,
        checkId,
        errorType: "unexpected-error",
        lastAttempt,
      });
      throw new AiCheckRetry(checkId, "unexpected-error");
    }
  };
}

/** Registers the handler on a queue of this file's own small kind. The worker's runtime has its own list of jobs. */
export async function registerAiCheckJob(
  queue: JobQueue,
  deps: AiCheckDeps,
  log: (entry: AiCheckJobLog) => void = () => undefined,
): Promise<void> {
  await queue.work(AI_CHECK_JOB, { ...AI_CHECK_RETRY }, aiCheckJobHandler(deps, log));
}
