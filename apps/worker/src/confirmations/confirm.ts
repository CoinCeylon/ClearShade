/*
 * The confirmation tracker (issue #33, step 9; DESIGN §5.6 "Confirmation").
 *
 *   submitted  ->  confirmed   when the transaction is `CONFIRMATION_DEPTH` blocks deep (3 on Preprod)
 *   submitted  ->  expired     when the chain does not have it and the tip is past its validity window
 *   built, signed -> expired   when the tip is past the validity window: it can no longer be included,
 *                              and whatever it reserved is free again
 *
 * The clock is the chain's: the tip's slot, never this machine's time. Each change is one database
 * transaction that also appends `transaction.<status>` for the organisation that asked for the
 * transaction, and it is made only if the row still has the status it was read with.
 */
import type { ChainReader } from "@clearshade/api/chain";
import {
  and,
  custodyIntents,
  eq,
  inArray,
  listings,
  markRequestPledged,
  transactions,
  type Db,
} from "@clearshade/api/db";
import { appendEvent } from "@clearshade/api/events";

import type { Log } from "../runtime/logger.js";

export type ConfirmationsDeps = {
  db: Db;
  chain: ChainReader;
  log: Log;
  confirmationDepth: number;
  now?: () => Date;
};

export type ConfirmationsReport = { confirmed: number; expired: number; waiting: number };

type Row = typeof transactions.$inferSelect;

export async function runConfirmations(deps: ConfirmationsDeps): Promise<ConfirmationsReport> {
  const { db, chain, log } = deps;
  const now = deps.now ?? (() => new Date());
  const report: ConfirmationsReport = { confirmed: 0, expired: 0, waiting: 0 };
  const rows = await db
    .select()
    .from(transactions)
    .where(inArray(transactions.status, ["built", "signed", "submitted"]));
  if (rows.length === 0) return report;
  const tip = await chain.tip();
  // A transaction is valid in slots before `invalid_hereafter`: at or after it, it can never be included.
  const windowPassed = (row: Row) => row.validToSlot !== null && BigInt(tip.slot) >= row.validToSlot;

  async function move(row: Row, status: "confirmed" | "expired", blockHash: string | null): Promise<boolean> {
    return db.transaction(async (tx) => {
      const changed = await tx
        .update(transactions)
        .set({
          status,
          updatedAt: now(),
          ...(status === "confirmed" ? { confirmedAt: now(), blockHash } : {}),
        })
        .where(and(eq(transactions.id, row.id), eq(transactions.status, row.status)))
        .returning({ id: transactions.id });
      // Someone else moved it first: nothing to announce.
      if (changed.length === 0) return false;
      if (row.createdByOrg !== null)
        await appendEvent(tx, {
          audienceOrgId: row.createdByOrg,
          type: `transaction.${status}`,
          titleId: row.titleId,
          subjectId: row.id,
          data: { transactionId: row.id, status, txHash: row.txHash },
        });
      // A List that is confirmed is an offer: the buyer, and in a bank-confirmed sale the buyer's
      // bank, are told that it exists (#43). The listing's ID only: the terms are on Cardano.
      if (status === "confirmed" && row.purpose === "list") {
        const [listing] = await tx.select().from(listings).where(eq(listings.transactionId, row.id));
        if (listing !== undefined)
          for (const audienceOrgId of new Set([listing.buyerOrgId, listing.buyerBankOrgId]))
            if (audienceOrgId !== null)
              await appendEvent(tx, {
                audienceOrgId,
                type: "listing.offered",
                titleId: listing.titleId,
                subjectId: listing.id,
                data: { listingId: listing.id },
              });
      }
      // A confirmed Pledge belongs to the financing request its custody intent was bound to (#43).
      // The chain names a one-time key, not the request; the intent, consumed for this body, does.
      if (status === "confirmed" && row.purpose === "pledge") {
        const [intent] = await tx
          .select({ financingRequestId: custodyIntents.financingRequestId })
          .from(custodyIntents)
          .where(
            and(
              eq(custodyIntents.action, "pledge"),
              eq(custodyIntents.status, "consumed"),
              eq(custodyIntents.consumedTxHash, row.bodyHash),
            ),
          );
        if (intent?.financingRequestId != null)
          await markRequestPledged(tx, intent.financingRequestId, now());
      }
      return true;
    });
  }

  for (const row of rows) {
    if (row.status !== "submitted") {
      if (windowPassed(row) && (await move(row, "expired", null))) report.expired += 1;
      continue;
    }
    const found = row.txHash === null ? null : await chain.tx(row.txHash);
    if (found !== null) {
      if (tip.height - found.blockHeight >= deps.confirmationDepth) {
        if (await move(row, "confirmed", found.blockHash)) report.confirmed += 1;
      } else report.waiting += 1;
      continue;
    }
    if (windowPassed(row)) {
      if (await move(row, "expired", null)) report.expired += 1;
    } else report.waiting += 1;
  }
  if (report.confirmed + report.expired > 0) log.info({ ...report }, "transactions moved");
  return report;
}
