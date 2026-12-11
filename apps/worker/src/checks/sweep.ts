/**
 * The sweep for checks that were stored and never queued (issue #42).
 *
 * The API stores a check and then sends its job; if the API stops between the two, the check is
 * `queued` in the database and no job exists, so nothing would ever run it. This finds such checks
 * and sends their job.
 *
 * It cannot run a check twice, because of how a job is named: the job's ID is the check's ID, for the
 * API's send and for this one alike, and pg-boss keeps one job for one ID in a queue. Sending a job
 * whose ID is taken does nothing (`send` gives null): the insert is `ON CONFLICT DO NOTHING` on the
 * job's primary key, read in pg-boss 12.41.0's `insertJobs`. So the sweep does not ask whether a job
 * exists, which could change between the question and the send; it sends, and the database decides.
 * A check that already has a job, waiting, running, done or failed, is left as it is.
 *
 * A check is only looked at once it has been `queued` for longer than the grace period, so that the
 * API's own send, which follows the insert at once, normally comes first. Being early would not be an
 * error either: the API's send would then be the one that does nothing.
 *
 * The sweep reads `ai_checks` and sends to the queue as the platform's runtime role. It needs
 * nothing of the check's own role and no key.
 */
import { aiChecks, and, eq, sql, type Db } from "@clearshade/api/db";
import { AI_CHECK_JOB } from "@clearshade/shared";

export const AI_CHECK_SWEEP_JOB = "ai-check-sweep";
/** How often the sweep runs. */
export const SWEEP_EVERY_SECONDS = 60;
/** How long a check may be `queued` before the sweep sends its job. */
export const SWEEP_GRACE_SECONDS = 60;
/** How many checks one run sends at most, oldest first. The next run takes the rest. */
export const SWEEP_LIMIT = 100;

/** The little of the queue the sweep uses: a send that names the job's ID. Null: that ID has a job already. */
export type SweepQueue = {
  send(name: string, data: object | null, options: { id: string }): Promise<string | null>;
};

export type SweepDeps = {
  /** The platform's runtime role: it reads `ai_checks`. */
  db: Db;
  queue: SweepQueue;
  graceSeconds?: number;
  limit?: number;
  now?: () => Date;
};

export type SweepResult = {
  /** Checks that have been `queued` for longer than the grace period. */
  found: number;
  /** Of those, the ones that had no job: their job was sent now. */
  sent: number;
  /** Of those, the ones whose job exists already: nothing was done. */
  alreadyQueued: number;
};

/** One run of the sweep. Safe to run at any time, by any number of workers at once. */
export async function sweepQueuedChecks(deps: SweepDeps): Promise<SweepResult> {
  const now = deps.now?.() ?? new Date();
  const before = new Date(now.getTime() - (deps.graceSeconds ?? SWEEP_GRACE_SECONDS) * 1000);
  const waiting = await deps.db
    .select({ id: aiChecks.id })
    .from(aiChecks)
    .where(and(eq(aiChecks.status, "queued"), sql`${aiChecks.createdAt} < ${before.toISOString()}`))
    .orderBy(aiChecks.createdAt, aiChecks.id)
    .limit(deps.limit ?? SWEEP_LIMIT);

  let sent = 0;
  for (const { id } of waiting) {
    // The job carries the check's ID and nothing else, as the API's does, and has that ID for its own.
    if ((await deps.queue.send(AI_CHECK_JOB, { checkId: id }, { id })) !== null) sent += 1;
  }
  return { found: waiting.length, sent, alreadyQueued: waiting.length - sent };
}
