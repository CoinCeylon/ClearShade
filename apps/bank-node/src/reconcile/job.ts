/*
 * The reconciliation job (#40, step 4): one run at a time per bank, every ten minutes with
 * jitter, and on demand. Each run is a row in `reconciliation_runs`.
 *
 * Only one run at a time: a PostgreSQL advisory lock, held by a transaction that stays open for
 * the length of the run. Each bank has its own database, so the lock is per bank. A second
 * caller does not wait: it is told a run is under way.
 */
import { eq, sql } from "drizzle-orm";

import { reconciliationRuns } from "../db/schema.js";
import { failureReason } from "../saga/runner.js";
import { apply, type Outcome } from "./apply.js";
import { decide } from "./decide.js";
import { gather, type ReconcileDeps } from "./snapshot.js";

/** Every ten minutes. */
export const RECONCILE_INTERVAL_MS = 10 * 60_000;
/** Each wait is longer or shorter by up to this share, so three banks do not read the chains at once. */
export const RECONCILE_JITTER = 0.1;
/** The advisory lock's key: the bytes of "cs-recon". */
export const RECONCILE_LOCK_KEY = 0x63732d7265636f6en;

export type Trigger = "timer" | "officer" | "event";

export type RunSummary =
  | ({ ok: true; loans: number; unread: number } & Outcome)
  /** The run could not read a chain's time, or failed before it could act. A code, never a message. */
  | { ok: false; reason: string };

export type RunResult =
  | { ran: true; runId: string; startedAt: Date; finishedAt: Date; summary: RunSummary }
  /** Another run holds the lock. */
  | { ran: false };

/** One run: gather, decide, apply. Returns `ran: false` at once while another run is under way. */
export function runReconciliation(deps: ReconcileDeps, trigger: Trigger): Promise<RunResult> {
  const { db, clock, log } = deps.console.saga;
  return db.transaction(async (lock): Promise<RunResult> => {
    const held = await lock.execute<{ locked: boolean }>(
      sql`select pg_try_advisory_xact_lock(${RECONCILE_LOCK_KEY}) as locked`,
    );
    if (held.rows[0]?.locked !== true) return { ran: false };

    // The run's own writes go through the pool, not through the transaction that holds the lock:
    // an action that fails must not undo the ones before it.
    const startedAt = new Date(clock());
    const [run] = await db.insert(reconciliationRuns).values({ startedAt, trigger }).returning();
    if (run === undefined) throw new Error("the run was not recorded");

    let summary: RunSummary;
    try {
      const gathered = await gather(deps);
      const outcome = await apply(deps, gathered, decide(gathered.snapshot));
      summary = {
        ok: true,
        loans: gathered.snapshot.subjects.length,
        unread: gathered.unread.size,
        ...outcome,
      };
    } catch (error) {
      summary = { ok: false, reason: failureReason(error) };
      log.error({ reason: summary.reason }, "a reconciliation run failed");
    }
    const finishedAt = new Date(clock());
    await db.update(reconciliationRuns).set({ finishedAt, summary }).where(eq(reconciliationRuns.id, run.id));
    return { ran: true, runId: run.id, startedAt, finishedAt, summary };
  });
}

export type ReconcileJob = {
  /** Runs soon, once, however often it is asked: for an event that may have changed a title. */
  kick(): void;
  stop(): Promise<void>;
};

/** Starts the timer. `random` gives the jitter; `setTimer` is the system's unless a test gives one. */
export function startReconcileJob(
  deps: ReconcileDeps,
  options: { intervalMs?: number; kickDelayMs?: number; random?: () => number } = {},
): ReconcileJob {
  const interval = options.intervalMs ?? RECONCILE_INTERVAL_MS;
  const kickDelay = options.kickDelayMs ?? 2_000;
  const random = options.random ?? Math.random;
  const { log } = deps.console.saga;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let kicked: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const run = (trigger: Trigger): Promise<unknown> => {
    running = running
      .then(() => (stopped ? undefined : runReconciliation(deps, trigger)))
      .catch((error: unknown) => {
        log.error({ reason: failureReason(error) }, "the reconciliation job could not run");
      });
    return running;
  };
  const schedule = (): void => {
    if (stopped) return;
    // Between 90% and 110% of the interval.
    const wait = Math.round(interval * (1 + RECONCILE_JITTER * (2 * random() - 1)));
    timer = setTimeout(() => {
      void run("timer").then(schedule);
    }, wait);
    timer.unref();
  };
  schedule();

  return {
    kick() {
      if (stopped || kicked !== undefined) return;
      kicked = setTimeout(() => {
        kicked = undefined;
        void run("event");
      }, kickDelay);
      kicked.unref();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(kicked);
      await running;
    },
  };
}
