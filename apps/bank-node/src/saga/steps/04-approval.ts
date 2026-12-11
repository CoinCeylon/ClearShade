/*
 * Step 4, approval (DESIGN §7.1 step 4; §7.4).
 *
 * The saga waits here until an officer approves the loan. `approveLoan` is called by the
 * command `saga:approve` now and by the console's API later (#39). It stores the loan, with its
 * collateral method, and fixes the two dates the chains will see:
 *
 *   - the claim's expiry on Midnight: the tenor plus 30 days, rounded up to a week, in block
 *     time, so the chain shows only a rough term;
 *   - for a claim-and-pledge loan, `enforceable_after` on Cardano: the tenor, rounded up to a
 *     week (to an hour only in demo mode).
 *
 * It refuses a loan whose dates do not fit under the registry's lifetime cap: a pledge must
 * never outlive its claim.
 */
import { HOUR_MS, roundUpTo, WEEK_MS } from "@clearshade/shared";
import { z } from "zod";

import { loans } from "../../db/schema.js";
import { applyTransition, lockSaga } from "../store.js";
import { CLAIM_GRACE_DAYS, type SagaDeps, type Step } from "../types.js";

const DAY_MS = 86_400_000;

export const LoanApproval = z.strictObject({
  /** A decimal amount with up to two places, as text: never a float. */
  amount: z.string().regex(/^(?!0+(?:\.0+)?$)\d{1,18}(?:\.\d{1,2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  tenorDays: z.number().int().min(1).max(3650),
  collateralMethod: z.enum(["claim_only", "claim_and_pledge"]),
  clientRef: z.string().trim().min(1).max(120),
  terms: z.record(z.string(), z.unknown()).default({}),
});
export type LoanApproval = z.input<typeof LoanApproval>;

export type ApprovalRefusal =
  | "saga_not_found"
  | "not_awaiting_approval"
  | "pledge_needs_a_verified_title"
  | "pledge_not_configured"
  | "claim_expiry_beyond_cap"
  | "enforceable_after_beyond_cap";

export class ApprovalRefused extends Error {
  readonly code: ApprovalRefusal;
  constructor(code: ApprovalRefusal) {
    super(`the loan is not approved: ${code}`);
    this.name = "ApprovalRefused";
    this.code = code;
  }
}

/** The dates of a loan approved now, and whether they fit under the registry's cap. */
export function loanDates(input: {
  nowMs: number;
  /** The latest block's time on Midnight, in seconds: what `registered_at` will be close to. */
  blockTime: bigint;
  maxClaimLife: bigint;
  tenorDays: number;
  enforceRounding: "week" | "hour";
}): { expiresAt: bigint; enforceableAfter: bigint; capAt: bigint } {
  const capAt = input.blockTime + input.maxClaimLife;
  const blockMs = Number(input.blockTime) * 1000;
  const expiresAt = BigInt(
    roundUpTo(blockMs + (input.tenorDays + CLAIM_GRACE_DAYS) * DAY_MS, WEEK_MS) / 1000,
  );
  const unit = input.enforceRounding === "hour" ? HOUR_MS : WEEK_MS;
  const enforceableAfter = BigInt(roundUpTo(input.nowMs + input.tenorDays * DAY_MS, unit));
  return { expiresAt, enforceableAfter, capAt };
}

export type ApprovedLoan = {
  loanId: string;
  /** The claim's expiry on Midnight: block time, in seconds. */
  claimExpiresAt: bigint;
  /** From when the pledge may be enforced: POSIX milliseconds. Null for a claim-only loan. */
  enforceableAfter: bigint | null;
};

/** Approves the loan of a saga that waits at step 4, and sends the saga on to step 5. */
export async function approveLoan(
  deps: Pick<SagaDeps, "db" | "audit" | "clock" | "midnight" | "cardano" | "enforceRounding">,
  sagaId: string,
  approval: LoanApproval,
  actor = "system",
): Promise<ApprovedLoan> {
  const input = LoanApproval.parse(approval);
  // Read from Midnight before the saga is locked: the lock is held for as short as can be.
  const blockTime = await deps.midnight.reader.latestBlockTime();
  const maxClaimLife = await deps.midnight.maxClaimLife();
  const dates = loanDates({
    nowMs: deps.clock(),
    blockTime,
    maxClaimLife,
    tenorDays: input.tenorDays,
    enforceRounding: deps.enforceRounding,
  });
  const pledged = input.collateralMethod === "claim_and_pledge";

  return deps.db.transaction(async (tx) => {
    const saga = await lockSaga(tx, sagaId);
    if (saga === null) throw new ApprovalRefused("saga_not_found");
    if (saga.state !== "awaiting_approval" || saga.step !== 4)
      throw new ApprovalRefused("not_awaiting_approval");

    if (pledged) {
      if (deps.cardano === null) throw new ApprovalRefused("pledge_not_configured");
      if (saga.data.verified !== "title" || !saga.data.title || !saga.data.titleId || !saga.data.reportHash)
        throw new ApprovalRefused("pledge_needs_a_verified_title");
      // The lender may enforce only while its claim can still be alive.
      if (dates.enforceableAfter >= dates.capAt * 1000n)
        throw new ApprovalRefused("enforceable_after_beyond_cap");
    }
    // The contract refuses an expiry past registered_at + max_claim_life; so does the bank, first.
    if (dates.expiresAt > dates.capAt) throw new ApprovalRefused("claim_expiry_beyond_cap");

    const now = new Date(deps.clock());
    const inserted = await tx
      .insert(loans)
      .values({
        financingRequestId: saga.financingRequestId,
        collateralMethod: input.collateralMethod,
        titleId: saga.data.titleId ?? null,
        clientRef: input.clientRef,
        amount: input.amount,
        currency: input.currency,
        tenorDays: input.tenorDays,
        terms: input.terms,
        enforceableAfter: pledged ? dates.enforceableAfter : null,
        outstanding: input.amount,
        status: "approved",
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: loans.id });
    const [loan] = inserted;
    if (loan === undefined) throw new Error("the loan was not stored");

    await applyTransition(
      tx,
      deps.audit,
      saga,
      {
        to: "step",
        step: 5,
        data: {
          loanId: loan.id,
          collateralMethod: input.collateralMethod,
          expiresAt: dates.expiresAt.toString(),
          ...(pledged ? { enforceableAfter: dates.enforceableAfter.toString() } : {}),
        },
        // The method and the tenor's rounding are the bank's own business: the event says only
        // that the loan was approved.
        detail: { approved: true },
      },
      now,
      actor,
    );
    return {
      loanId: loan.id,
      claimExpiresAt: dates.expiresAt,
      enforceableAfter: pledged ? dates.enforceableAfter : null,
    };
  });
}

/** A saga that reaches step 4 by the runner waits for a person. */
export const awaitApproval: Step = () => Promise.resolve({ to: "step", step: 4, state: "awaiting_approval" });
