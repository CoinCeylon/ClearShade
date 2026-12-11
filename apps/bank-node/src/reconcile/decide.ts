/*
 * What reconciliation decides (#40, DESIGN §7.3): given what the bank's database, the Midnight
 * registry and Cardano each say about one loan, what must be done and what an officer must be
 * told. A pure function: no clock, no database, no network. `snapshot.ts` gathers the facts and
 * `apply.ts` acts on the answer.
 *
 * The rule everything here protects (T21): a live pledge, or an open loan, always has a live
 * claim. So a claim is renewed before it runs out, never released while it is needed, and never
 * registered again here: if a claim was lost, another bank may hold the shipment now, and only
 * a person can decide what follows.
 *
 * Claim times are Midnight block time, in seconds. Pledge times are Cardano time, in POSIX
 * milliseconds. The two are never compared with each other, and neither with the local clock.
 */

const DAY_S = 86_400n;
const WEEK_S = 7n * DAY_S;

/** A claim this close to its expiry is renewed. */
export const RENEW_BEFORE_S = 14n * DAY_S;
/** How far a renewal moves the expiry, before rounding up to a week. */
export const RENEW_EXTENSION_S = 30n * DAY_S;
/** A claim this close to its lifetime cap is reported: no renewal can pass the cap. */
export const CAP_WARNING_S = 30n * DAY_S;
/** How long a case may be between its claim and its pledge before that is reported. */
export const SAGA_WINDOW_MS = 30 * 60_000;

export type LoanStatus =
  "awaiting_approval" | "approved" | "active" | "repaid" | "enforced" | "declined" | "refused";

/** What is known about one loan, from three places. */
export type Subject = {
  loan: {
    id: string;
    status: LoanStatus;
    collateralMethod: "claim_only" | "claim_and_pledge";
    /** POSIX milliseconds. A pledged loan only. */
    enforceableAfter: bigint | null;
  };
  /** The bank's claim for the loan, when it has one. */
  claim: {
    id: string;
    /** The bank's own record of it. */
    status: "pending" | "registered" | "released" | "expired";
    /** The claim as the registry shows it now. Null: there is none under the key. */
    onChain: { registeredAt: bigint; expiresAt: bigint } | null;
  } | null;
  /** Whether a title on Cardano is pledged to this loan's one-time key now. */
  pledgeHeld: boolean;
  /**
   * A pledged loan whose title was bought: it is no longer pledged, and the purchase paid this
   * loan's one-time key (an atomic swap, Mode B).
   */
  soldAndPaid: boolean;
  /** The tokens of that payment are still at the key, and no burn of them is on its way. */
  burnDue: boolean;
  /** The case that made the loan. */
  saga: {
    state: "running" | "awaiting_approval" | "completed" | "refused" | "compensated" | "alert";
    /** Running, and giving its claim up because the pledge did not happen. */
    compensating: boolean;
    /** The local time of its last change, POSIX milliseconds. */
    changedAtMs: number;
  } | null;
};

export type Snapshot = {
  /** Midnight's latest block time, in seconds. Claims are judged by it. */
  nowMn: bigint;
  /** The time of Cardano's tip, POSIX milliseconds. Pledges are judged by it. */
  nowMs: number;
  /** The node's own time, used for one thing: how long a case has been waiting. */
  localNowMs: number;
  /** The registry's lifetime cap of a claim, in seconds. */
  maxClaimLife: bigint;
  subjects: readonly Subject[];
  /** Titles pledged to a one-time key of this bank that no loan uses. */
  unknownPledges: readonly { titleId: string; keyHash: string }[];
};

export const ALERT_TYPES = [
  "cap_reached",
  "cap_approaching",
  "pledge_without_claim",
  "loan_without_claim",
  "unknown_pledge",
  "pledge_missing",
  "claim_without_loan",
  "enforce_available",
  /** Raised by `apply.ts`, not by the decision: a renewal that was due did not happen. */
  "renewal_failed",
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];
export type Severity = "info" | "warning" | "critical";

/** Something an officer must be told. The same condition always has the same `dedupeKey`. */
export type Finding = {
  type: AlertType;
  severity: Severity;
  loanId: string | null;
  claimId: string | null;
  /** What the alert is about: a loan's ID, or a title's for a pledge no loan uses. */
  subject: string;
  dedupeKey: string;
};

export type Action =
  /** Move the claim's expiry to `newExpiresAt` (block time, seconds). */
  | { do: "renew"; loanId: string; claimId: string; expiresAt: bigint; newExpiresAt: bigint }
  /** Give the claim up, through the release guard, which may still refuse. */
  | { do: "release"; loanId: string; claimId: string; reason: "loan_closed" | "compensation" }
  /** The title was bought and the bank was paid: close the loan (Mode B). */
  | { do: "repay"; loanId: string }
  /** Burn the tokens a sale paid, in place at the loan's one-time key. */
  | { do: "burn"; loanId: string };

export type Decision = { actions: Action[]; findings: Finding[] };

const SEVERITY: Record<AlertType, Severity> = {
  cap_reached: "critical",
  cap_approaching: "warning",
  pledge_without_claim: "critical",
  loan_without_claim: "critical",
  unknown_pledge: "critical",
  pledge_missing: "critical",
  claim_without_loan: "warning",
  enforce_available: "info",
  renewal_failed: "critical",
};

/** Seconds, rounded up to a whole week, so that an expiry shows only a rough tenor. */
export const roundUpToWeekSeconds = (seconds: bigint): bigint => ((seconds + WEEK_S - 1n) / WEEK_S) * WEEK_S;

const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * Where a renewal moves an expiry: 30 days on from the expiry (or from now, when it is already
 * past), rounded up to a week, and never past the cap. Only a value cut at the cap may fall
 * between weeks.
 */
export function renewalTarget(
  claim: { registeredAt: bigint; expiresAt: bigint },
  nowMn: bigint,
  maxClaimLife: bigint,
): bigint {
  const wanted = roundUpToWeekSeconds(max(claim.expiresAt, nowMn) + RENEW_EXTENSION_S);
  return min(wanted, claim.registeredAt + maxClaimLife);
}

function decideOne(subject: Subject, snapshot: Snapshot, out: Decision): void {
  const { loan, claim, saga } = subject;
  const { nowMn, nowMs, localNowMs, maxClaimLife } = snapshot;
  const find = (type: AlertType): void => {
    out.findings.push({
      type,
      severity: SEVERITY[type],
      loanId: loan.id,
      claimId: claim?.id ?? null,
      subject: loan.id,
      dedupeKey: `${type}:${loan.id}`,
    });
  };

  const onChain = claim?.onChain ?? null;
  // The registry's own rule: the second `expiresAt` itself is already free.
  const live = onChain !== null && nowMn < onChain.expiresAt;
  const given = claim === null || claim.status === "released";

  // Mode B: the buyer paid the bank's key in the same transaction that took the title.
  if (loan.status === "active" && subject.soldAndPaid && !subject.pledgeHeld) {
    out.actions.push({ do: "repay", loanId: loan.id });
    if (subject.burnDue) out.actions.push({ do: "burn", loanId: loan.id });
    return;
  }
  // A burn that did not go through the first time is tried again.
  if (loan.status === "repaid" && subject.burnDue) out.actions.push({ do: "burn", loanId: loan.id });

  // What needs the claim: a pledge on the chain, whatever the bank's records say, and a loan
  // that is still owed. An enforced loan is still owed: the bank holds the goods' title.
  const owed = loan.status === "active" || loan.status === "enforced";
  const needed = subject.pledgeHeld || owed;

  if (needed && !live) {
    // Never registered again from here: another bank may have registered in the gap.
    find(subject.pledgeHeld ? "pledge_without_claim" : "loan_without_claim");
  }

  if (needed && live) {
    const cap = onChain.registeredAt + maxClaimLife;
    let capReached = false;
    if (onChain.expiresAt - nowMn < RENEW_BEFORE_S) {
      const newExpiresAt = renewalTarget(onChain, nowMn, maxClaimLife);
      if (newExpiresAt > onChain.expiresAt && claim !== null)
        out.actions.push({
          do: "renew",
          loanId: loan.id,
          claimId: claim.id,
          expiresAt: onChain.expiresAt,
          newExpiresAt,
        });
      else capReached = true;
    }
    if (capReached) find("cap_reached");
    else if (cap - nowMn < CAP_WARNING_S) find("cap_approaching");
  }

  // A pledged loan whose title is not pledged to its key.
  if (loan.collateralMethod === "claim_and_pledge" && !subject.pledgeHeld) {
    if (loan.status === "active") find("pledge_missing");
    if (loan.status === "approved") {
      // The case is between its claim and its pledge, or is giving the claim up: leave it alone,
      // unless it has been there too long.
      const open = saga !== null && (saga.state === "running" || saga.state === "awaiting_approval");
      const waiting = open && (saga.compensating || localNowMs - saga.changedAtMs < SAGA_WINDOW_MS);
      if (!waiting && live) find("pledge_missing");
    }
  }

  // A claim nothing needs any more: the loan was repaid, or the case ended without a loan.
  const closed = loan.status === "repaid" || loan.status === "declined" || loan.status === "refused";
  if (closed && !subject.pledgeHeld && live && claim !== null && !given) {
    find("claim_without_loan");
    const sagaOver = saga === null || saga.state !== "running";
    // The guard has the last word: it refuses while a signed Pledge could still land.
    if (sagaOver)
      out.actions.push({
        do: "release",
        loanId: loan.id,
        claimId: claim.id,
        reason: loan.status === "repaid" ? "loan_closed" : "compensation",
      });
  }

  if (
    loan.status === "active" &&
    subject.pledgeHeld &&
    loan.enforceableAfter !== null &&
    BigInt(nowMs) >= loan.enforceableAfter
  )
    find("enforce_available");
}

/** What follows from a snapshot. The same snapshot always gives the same answer. */
export function decide(snapshot: Snapshot): Decision {
  const out: Decision = { actions: [], findings: [] };
  for (const subject of snapshot.subjects) decideOne(subject, snapshot, out);
  for (const pledge of snapshot.unknownPledges)
    out.findings.push({
      type: "unknown_pledge",
      severity: SEVERITY.unknown_pledge,
      loanId: null,
      claimId: null,
      subject: pledge.titleId,
      dedupeKey: `unknown_pledge:${pledge.titleId}`,
    });
  return out;
}
