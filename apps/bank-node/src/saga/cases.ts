/*
 * The private facts of a case, read from the bank's own tables when a step needs them. They are
 * never copied into the saga's `data`, never logged and never sent to the platform: the bill
 * number and its salt, the shipment key, the claim secret, the nonce, the loan's amount.
 */
import { shipmentKey } from "@clearshade/shared";
import { eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { claims, inbox, loans, oneTimeKeys } from "../db/schema.js";
import type { Saga, SagaDeps } from "./types.js";

export class CaseError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`the case cannot go on: ${code}`);
    this.name = "CaseError";
    this.code = code;
  }
}

export type InboxCase = typeof inbox.$inferSelect;
export type ClaimRow = typeof claims.$inferSelect;
export type LoanRow = typeof loans.$inferSelect;

/** The request the saga was opened for. */
export async function loadCase(db: Db, saga: Saga): Promise<InboxCase> {
  if (saga.financingRequestId === null) throw new CaseError("case_has_no_request");
  const rows = await db.select().from(inbox).where(eq(inbox.requestId, saga.financingRequestId));
  const [row] = rows;
  if (row === undefined) throw new CaseError("case_not_in_inbox");
  return row;
}

export async function loadLoan(db: Db, saga: Saga): Promise<LoanRow> {
  const loanId = saga.data.loanId ?? saga.loanId;
  if (!loanId) throw new CaseError("case_has_no_loan");
  const rows = await db.select().from(loans).where(eq(loans.id, loanId));
  const [row] = rows;
  if (row === undefined) throw new CaseError("loan_not_found");
  return row;
}

/** The loan's claim, with its secret. Null before step 5 has written it. */
export async function loadClaim(db: Db, saga: Saga): Promise<ClaimRow | null> {
  const loanId = saga.data.loanId ?? saga.loanId;
  if (!loanId) return null;
  const rows = await db.select().from(claims).where(eq(claims.loanId, loanId));
  return rows[0] ?? null;
}

/** The one-time pledge key allocated for the loan, if any. */
export async function loadOneTimeKey(
  db: Db,
  loanId: string,
): Promise<{ accountIndex: number; keyHash: string } | null> {
  const rows = await db
    .select({
      accountIndex: oneTimeKeys.accountIndex,
      keyHash: oneTimeKeys.keyHash,
      usedFor: oneTimeKeys.usedFor,
    })
    .from(oneTimeKeys)
    .where(eq(oneTimeKeys.loanId, loanId));
  const key = rows.find((row) => row.usedFor === "pledge");
  return key ? { accountIndex: key.accountIndex, keyHash: key.keyHash } : null;
}

/**
 * The Midnight key of the case's shipment (DESIGN §6.1). Registered with the scrubber the moment
 * it exists: with the consortium's pepper it identifies the shipment, and it must never be
 * logged.
 */
export function shipmentKeyOf(
  deps: Pick<SagaDeps, "keys" | "scrubber">,
  carrierCode: string,
  blNumber: string,
): Uint8Array {
  const key = shipmentKey(deps.keys.pepper(), carrierCode, blNumber);
  deps.scrubber.addBytes(key);
  return key;
}
