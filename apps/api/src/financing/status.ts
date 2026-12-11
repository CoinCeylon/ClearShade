/*
 * How a financing request changes status (issue #43, item 3).
 *
 *   open -> declined   the bank it is addressed to posts a reason code (`declineRequest`)
 *   open -> pledged    the pledge made for it is on the chain (`markRequestPledged`)
 *
 * Both are one UPDATE that names the statuses it may leave, inside the caller's transaction.
 */
import type { FinancingDeclineReason } from "@clearshade/shared";
import { and, eq, inArray } from "drizzle-orm";

import type { DbTransaction } from "../db/client.js";
import { financingRequests } from "../db/schema.js";
import { appendEvent } from "../events/append.js";

export const FINANCING_REQUEST_DECLINED = "financing_request.declined";

/** A request can be declined while the bank has not pledged: before it answered, or after it accepted. */
const DECLINABLE = ["open", "accepted"] as const;

export type DeclineOutcome =
  /** Declined now. The exporter has been told. */
  | "declined"
  /** It was declined before, with this same code: nothing changed, and the answer is the same. */
  | "already-declined"
  /** No request with this ID is addressed to this bank. */
  | "not-found"
  /** It is pledged, withdrawn or closed, or was declined with another code. */
  | "not-open";

/**
 * Declines a request for the bank it is addressed to, and tells the exporter with
 * `financing_request.declined`: the request's ID and the code. Another bank's request is not found.
 */
export async function declineRequest(
  tx: DbTransaction,
  input: { requestId: string; bankOrgId: string; reasonCode: FinancingDeclineReason; now: Date },
): Promise<DeclineOutcome> {
  const [declined] = await tx
    .update(financingRequests)
    .set({ status: "declined", declineReason: input.reasonCode, updatedAt: input.now })
    .where(
      and(
        eq(financingRequests.id, input.requestId),
        eq(financingRequests.bankOrgId, input.bankOrgId),
        inArray(financingRequests.status, [...DECLINABLE]),
      ),
    )
    .returning({ exporterOrgId: financingRequests.exporterOrgId, titleId: financingRequests.titleId });
  if (declined === undefined) {
    const [row] = await tx
      .select({ status: financingRequests.status, declineReason: financingRequests.declineReason })
      .from(financingRequests)
      .where(
        and(eq(financingRequests.id, input.requestId), eq(financingRequests.bankOrgId, input.bankOrgId)),
      );
    if (row === undefined) return "not-found";
    return row.status === "declined" && row.declineReason === input.reasonCode
      ? "already-declined"
      : "not-open";
  }
  // IDs and a code: the general rules of the feed apply, and find nothing to refuse.
  await appendEvent(tx, {
    audienceOrgId: declined.exporterOrgId,
    type: FINANCING_REQUEST_DECLINED,
    titleId: declined.titleId,
    subjectId: input.requestId,
    data: { financingRequestId: input.requestId, reasonCode: input.reasonCode },
  });
  return "declined";
}

/**
 * PLUG IN HERE (#32): the pledge made for a request is on the chain.
 *
 * Nothing calls this yet. A pledge on the chain names a one-time key and the report's hash, not the
 * bank and not the request, so the indexer of #33 cannot tell on its own which request a pledge
 * belongs to: two banks asked with the same check would look alike. The link is the transaction
 * row of #32: the pledge transaction is built for one financing request (custody signs it only
 * against an open request of the bank that asks). When that transaction is confirmed, whoever
 * records the confirmation (the worker's confirmation tracker, or the indexer once it can read
 * the transaction's row) calls this with the request the transaction was built for.
 *
 * Returns true if the request was open or accepted and is now pledged.
 */
export async function markRequestPledged(tx: DbTransaction, requestId: string, now: Date): Promise<boolean> {
  const moved = await tx
    .update(financingRequests)
    .set({ status: "pledged", updatedAt: now })
    .where(and(eq(financingRequests.id, requestId), inArray(financingRequests.status, [...DECLINABLE])))
    .returning({ id: financingRequests.id });
  return moved.length === 1;
}
