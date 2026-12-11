/*
 * Crash recovery (#31, "How to do it" 13): run once at start-up, before the loop.
 *
 * A node that stopped in the middle of a step does not know what its last call did. Recovery
 * does not guess from the saga's own record: for each open saga it reads the two chains.
 *
 *   - From step 6 on, with a claim not yet recorded as registered: a live claim made with this
 *     loan's secret means the claim landed; a rival's live claim means the case is refused (the
 *     step does that); none means step 6 runs again.
 *   - At step 9, after the transaction's ID was stored: confirmed on Cardano means go on to
 *     disbursement; on the chain but young means wait; not on the chain means step 9 waits for
 *     the window and then turns to compensation.
 *
 * It sends nothing to any chain and is safe to run any number of times: a second run finds
 * every saga where the first left it.
 */
import { eq, sql } from "drizzle-orm";

import { claims, sagas } from "../db/schema.js";
import { loadClaim } from "./cases.js";
import { claimOnChain } from "./steps/06-register-claim.js";
import { pledgeOnChain } from "./steps/09-sign-and-confirm.js";
import { applyTransition, lockSaga, toSaga } from "./store.js";
import type { SagaDeps, Transition } from "./types.js";

export type RecoveryReport = { looked: number; changed: number; failed: number };

export async function recover(deps: SagaDeps): Promise<RecoveryReport> {
  const open = await deps.db.select().from(sagas).where(eq(sagas.state, "running")).orderBy(sagas.createdAt);
  const report: RecoveryReport = { looked: 0, changed: 0, failed: 0 };

  for (const row of open) {
    report.looked += 1;
    const saga = toSaga(row);
    try {
      let transition: Transition | null = null;

      if (saga.step >= 6 && saga.step <= 9) {
        const claim = await loadClaim(deps.db, saga);
        if (claim !== null && claim.status === "pending") {
          const seen = await claimOnChain(deps, claim);
          if (seen.state === "ours") {
            await deps.db
              .update(claims)
              .set({ status: "registered", registeredAt: seen.registeredAt ?? seen.blockTime })
              .where(eq(claims.id, claim.id));
            report.changed += 1;
          }
        }
      }
      if (saga.step === 9) transition = await pledgeOnChain(deps, saga);

      // Whatever the saga was waiting for when the node stopped, look at it now.
      const due = row.nextAttemptAt !== null;
      if (transition === null && !due) continue;
      await deps.db.transaction(async (tx) => {
        const locked = await lockSaga(tx, saga.id);
        if (locked === null || locked.version !== saga.version || locked.state !== "running") return;
        if (transition !== null && transition.to === "step") {
          await applyTransition(
            tx,
            deps.audit,
            locked,
            { ...transition, detail: { ...transition.detail, recovered: true } },
            new Date(deps.clock()),
          );
          report.changed += 1;
        } else if (due) {
          await tx
            .update(sagas)
            .set({ nextAttemptAt: null })
            .where(sql`${sagas.id} = ${saga.id}`);
          report.changed += 1;
        }
      });
    } catch (error) {
      // One saga that cannot be read must not stop the others: the loop will try it again.
      report.failed += 1;
      deps.log.warn(
        { sagaId: saga.id, reason: error instanceof Error ? error.name : "error" },
        "a saga could not be recovered yet",
      );
    }
  }
  deps.log.info(report, "saga recovery finished");
  return report;
}
