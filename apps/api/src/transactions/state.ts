/*
 * The life of a transaction the platform built (issue #32, step 2). A pure function: the status a
 * row has, what happened, and the status it has next. Anything not listed throws.
 *
 *   built      allWitnessed -> signed      windowPassed -> expired    rejected -> failed
 *   signed     accepted -> submitted       rejected -> failed         windowPassed -> expired
 *   submitted  deep -> confirmed           windowPassed -> expired
 *
 * `confirmed`, `expired` and `failed` are final. A window is never extended: an expired
 * transaction is built again. (`built -> failed` is custody or the fee sponsor refusing to sign
 * what was built: the row is closed and what it reserved is free again.)
 */
export const TRANSACTION_STATUSES = [
  "built",
  "signed",
  "submitted",
  "confirmed",
  "expired",
  "failed",
] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export const TRANSACTION_EVENTS = ["allWitnessed", "accepted", "rejected", "deep", "windowPassed"] as const;
export type TransactionEvent = (typeof TRANSACTION_EVENTS)[number];

const TRANSITIONS: Record<TransactionStatus, Partial<Record<TransactionEvent, TransactionStatus>>> = {
  built: { allWitnessed: "signed", windowPassed: "expired", rejected: "failed" },
  signed: { accepted: "submitted", rejected: "failed", windowPassed: "expired" },
  submitted: { deep: "confirmed", windowPassed: "expired" },
  confirmed: {},
  expired: {},
  failed: {},
};

export const FINAL_STATUSES: readonly TransactionStatus[] = ["confirmed", "expired", "failed"];
export const isFinal = (status: TransactionStatus): boolean => FINAL_STATUSES.includes(status);

export class TransitionError extends Error {
  override name = "TransitionError";
  constructor(
    readonly from: TransactionStatus,
    readonly event: TransactionEvent,
  ) {
    super(`a ${from} transaction cannot take "${event}"`);
  }
}

/** The status after `event`. Throws `TransitionError` for a transition that is not allowed. */
export function nextStatus(from: TransactionStatus, event: TransactionEvent): TransactionStatus {
  const to = TRANSITIONS[from][event];
  if (to === undefined) throw new TransitionError(from, event);
  return to;
}

/** One step of a transaction's life, as it is recorded on the row. */
export type Transition = {
  from: TransactionStatus;
  to: TransactionStatus;
  event: TransactionEvent;
  at: string;
};
