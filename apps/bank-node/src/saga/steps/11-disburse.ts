/*
 * Step 11, disburse (DESIGN §7.1 step 11; §7.4).
 *
 * Money moves last. For a claim-and-pledge loan, only after the pledge has 3 confirmations on
 * Cardano; for a claim-only loan, only after the claim is on Midnight. Both are read from the
 * chains again here, whatever the saga's own record says.
 *
 * The bank's core banking system is told once: the loan's ID is the idempotency key.
 */
import { eq } from "drizzle-orm";

import { inbox, loans } from "../../db/schema.js";
import { loadClaim, loadLoan } from "../cases.js";
import { CONFIRMATIONS_NEEDED, type Step, type Transition } from "../types.js";
import { claimOnChain } from "./06-register-claim.js";

export const disburse: Step = async (deps, saga): Promise<Transition> => {
  const loan = await loadLoan(deps.db, saga);
  const claim = await loadClaim(deps.db, saga);
  if (claim === null) return { to: "alert", reason: "loan_has_no_claim" };

  // The claim first, for every loan: register before you lend.
  const seen = await claimOnChain(deps, claim);
  if (seen.state !== "ours") return { to: "alert", reason: "claim_not_on_chain_at_disbursement" };

  if (loan.collateralMethod === "claim_and_pledge") {
    const pledge = saga.data.signed?.at(-1);
    if (pledge === undefined) return { to: "alert", reason: "no_signed_transaction" };
    const confirmations = await deps.chain.confirmations(pledge.txHash);
    // Fewer than it had: the chain rolled back. Confirm it again before any money moves.
    if (confirmations === null || confirmations < CONFIRMATIONS_NEEDED)
      return { to: "step", step: 9, detail: { reason: "pledge_not_confirmed_at_disbursement" } };
  }

  if (loan.status !== "active") {
    await deps.coreBanking.disburse({
      loanId: loan.id,
      idempotencyKey: loan.id,
      amount: loan.amount,
      currency: loan.currency,
      clientRef: loan.clientRef,
    });
    await deps.db
      .update(loans)
      .set({ status: "active", updatedAt: new Date(deps.clock()) })
      .where(eq(loans.id, loan.id));
  }
  if (saga.financingRequestId !== null)
    await deps.db.update(inbox).set({ status: "done" }).where(eq(inbox.requestId, saga.financingRequestId));

  return { to: "done", state: "completed", detail: { disbursed: true } };
};
