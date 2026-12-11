/*
 * Step 10, compensation (DESIGN §7.1 step 10). Claim-and-pledge loans only.
 *
 * The pledge did not happen: the signing policy refused the transaction, the platform refused
 * to build it, or it never reached the chain. The claim on Midnight is given up, through the
 * release guard, and only when the chain shows that no transaction this saga signed can still
 * land (saga/compensation.ts). Inside the window the saga waits. If the pledge is on the chain
 * after all, there is nothing to compensate: the saga goes back to confirming it.
 *
 * If the chain is unclear, or the release keeps failing, the saga stops and a person is told.
 * A claim without a pledge is the safe side: the saga never errs the other way.
 */
import { MidnightError, MidnightNetworkError, ProofServerUnavailable } from "@clearshade/midnight";
import { eq } from "drizzle-orm";

import { claims, loans } from "../../db/schema.js";
import { MidnightNotReady } from "../../midnight/client.js";
import { ReleaseRefused } from "../../policy/release-guard.js";
import { loadClaim } from "../cases.js";
import { compensationAllowed } from "../compensation.js";
import type { SagaDeps, Step, Transition } from "../types.js";
import { declineAtPlatform } from "./03-already-financed.js";
import { claimOnChain } from "./06-register-claim.js";

const WAIT_SECONDS = 30;
/** Tries of the release before a person is told. */
const RELEASE_ATTEMPTS = 5;

async function closeLoan(deps: SagaDeps, loanId: string): Promise<void> {
  await deps.db
    .update(loans)
    .set({ status: "refused", updatedAt: new Date(deps.clock()) })
    .where(eq(loans.id, loanId));
}

export const compensate: Step = async (deps, saga): Promise<Transition> => {
  const signed = saga.data.signed ?? [];
  const claim = await loadClaim(deps.db, saga);
  const code = saga.data.refusal?.code ?? "pledge_failed";

  const verdict = await compensationAllowed(deps.chain, signed);
  if (!verdict.allowed) {
    if (verdict.reason === "inside_window")
      return { to: "wait", seconds: WAIT_SECONDS, detail: { waiting: "validity_window" } };
    // The pledge is on the chain: the loan stands, and so does its claim.
    if (verdict.reason === "pledge_landed")
      return { to: "step", step: 9, detail: { pledge: "landed_after_all" } };
    return { to: "alert", reason: "title_output_unknown" };
  }

  // Nothing of this saga can land any more. Is there a claim to give up?
  let releaseTx: { txId: string; txHash: string } | undefined;
  if (claim !== null && claim.status !== "released") {
    const seen = await claimOnChain(deps, claim);
    if (seen.state === "ours") {
      try {
        const tx = await deps.release.release(
          {
            key: claim.key,
            claimSecret: claim.claimSecret,
            titleId: saga.data.titleId ?? null,
            oneTimeKeyHash: saga.data.oneTimeKey?.keyHash ?? null,
            signed,
          },
          "compensation",
        );
        releaseTx = { txId: tx.txId, txHash: tx.txHash };
        deps.log.info({ sagaId: saga.id, midnightTx: tx.txId }, "claim released as compensation");
      } catch (error) {
        if (error instanceof ReleaseRefused) {
          if (error.code === "pledge_can_still_land") return { to: "wait", seconds: WAIT_SECONDS };
          if (error.code === "pledge_landed" || error.code === "still_pledged")
            return { to: "step", step: 9, detail: { pledge: "landed_after_all" } };
          return { to: "alert", reason: `release_refused:${error.code}` };
        }
        const transient =
          error instanceof ProofServerUnavailable ||
          error instanceof MidnightNetworkError ||
          error instanceof MidnightNotReady;
        if (transient && saga.attempts + 1 < RELEASE_ATTEMPTS) throw error;
        return {
          to: "alert",
          reason: error instanceof MidnightError ? `release_failed:${error.code}` : "release_failed",
        };
      }
    }
    await deps.db.update(claims).set({ status: "released" }).where(eq(claims.id, claim.id));
  }

  if (claim !== null) await closeLoan(deps, claim.loanId);
  await declineAtPlatform(deps, saga, "declined");
  return {
    to: "done",
    state: "compensated",
    ...(releaseTx ? { data: { releaseTx } } : {}),
    detail: { compensated: code },
  };
};
