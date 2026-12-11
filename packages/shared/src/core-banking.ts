/**
 * What a bank node tells its bank's own core banking system (DESIGN §7.1 step 11, §9; issue #44).
 *
 * These travel between a bank's node and that bank's core system, and nowhere else. They hold what
 * the platform never sees: a loan's amount and the bank's reference for its client. Nothing in the
 * platform API or in the event feed uses a schema from this file.
 *
 * The demo's core system is the stub in `simulators/bank-core`. A real one would be the bank's own.
 */
import { z } from "zod";

import { CurrencyCode } from "./schemas/primitives.js";

/** The bank node's own ID of a loan: a UUID. The core system books at most once for each. */
const LoanId = z.uuid();

/** An amount in the currency's minor units (cents): a whole number, more than nothing. */
const AmountMinor = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** POST /core/disbursements: pay a loan out. */
export const CoreDisbursementRequest = z.strictObject({
  loanId: LoanId,
  amountMinor: AmountMinor,
  currency: CurrencyCode,
  /** The bank's own reference for its client. The core system keeps it and never logs it. */
  clientRef: z.string().min(1).max(64),
  /** The day the money moves: `YYYY-MM-DD`. */
  valueDate: z.iso.date(),
});
export type CoreDisbursementRequest = z.infer<typeof CoreDisbursementRequest>;

/** Where a repayment came from: a tUSD-D settlement on Cardano, or a bank transfer (Mode A). */
export const CORE_REPAYMENT_SOURCES = ["tusd-d", "mode-a"] as const;

/** POST /core/repayments: a loan was repaid. */
export const CoreRepaymentRequest = z.strictObject({
  loanId: LoanId,
  amountMinor: AmountMinor,
  currency: CurrencyCode,
  source: z.enum(CORE_REPAYMENT_SOURCES),
});
export type CoreRepaymentRequest = z.infer<typeof CoreRepaymentRequest>;

/** The core system's answer to either notice: its own reference for the booking. */
export const CoreBooking = z.strictObject({
  coreRef: z.string().regex(/^(DISB|REPAY)-[A-Z0-9-]{4,60}$/),
  status: z.literal("booked"),
});
export type CoreBooking = z.infer<typeof CoreBooking>;

/** One line of the bank's own records, as GET /core/ledger lists it. */
export const CoreLedgerEntry = z.strictObject({
  type: z.enum(["disbursement", "repayment"]),
  coreRef: z.string(),
  loanId: LoanId,
  amountMinor: AmountMinor,
  currency: CurrencyCode,
  /** For a disbursement. */
  clientRef: z.string().optional(),
  valueDate: z.iso.date().optional(),
  /** For a repayment. */
  source: z.enum(CORE_REPAYMENT_SOURCES).optional(),
  bookedAt: z.iso.datetime(),
});
export type CoreLedgerEntry = z.infer<typeof CoreLedgerEntry>;

/** GET /core/ledger: the bank's own records, oldest first. */
export const CoreLedger = z.strictObject({
  bank: z.string(),
  entries: z.array(CoreLedgerEntry),
});
export type CoreLedger = z.infer<typeof CoreLedger>;

/**
 * A decimal amount with two places, as the bank node's database holds it ("35000.00"), in minor
 * units (3500000). Throws for anything else: a wrong amount must never be booked.
 */
export function amountToMinor(amount: string): number {
  const match = /^(0|[1-9][0-9]{0,15})\.([0-9]{2})$/.exec(amount);
  if (match === null) throw new RangeError("an amount is a decimal number with two places");
  const minor = Number(match[1]) * 100 + Number(match[2]);
  if (!Number.isSafeInteger(minor) || minor <= 0) throw new RangeError("an amount is more than nothing");
  return minor;
}
