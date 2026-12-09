import { z } from "zod";

import { api, post } from "./client";
import { BuyTransactionSchema } from "./offers";
import { TitleSummarySchema } from "./titles";

/*
 * The titles a wallet's key holds, and their surrender by that wallet (issue #47).
 *
 * `POST /v1/titles/{id}/surrender` is in DESIGN §8.2. The rest is not:
 *   GET  /v1/titles?holder=<keyHash>              the caller's titles that this payment key holds
 *   POST /v1/titles/{id}/surrender                from the holder: asks the carrier to take it back
 *   POST /v1/titles/{id}/surrender-transaction    once the carrier approved: the Surrender for the
 *                                                 holder's own wallet to sign
 * TODO(#43, #32): these shapes are proposals. Confirm them against the OpenAPI when they land.
 *
 * As with a payment, nothing the platform says here decides what the wallet signs. The surrender
 * page reads the title from Cardano and checks the transaction against that
 * (lib/wallet/check-surrender-tx.ts).
 */

export const HeldTitleSchema = TitleSummarySchema.extend({
  /** When the title last changed hands: when this key came to hold it. */
  acquiredAt: z.iso.datetime().optional(),
  /** The Surrender built for the holder's wallet: the one it may still sign, or the one it signed. */
  surrenderTransactionId: z.string().optional(),
});
export type HeldTitle = z.infer<typeof HeldTitleSchema>;

/** The caller's titles that a payment key holds. */
export async function listHeldTitles(keyHash: string, signal?: AbortSignal): Promise<HeldTitle[]> {
  return z
    .object({ items: z.array(HeldTitleSchema) })
    .parse(await api<unknown>(`/v1/titles?holder=${encodeURIComponent(keyHash)}`, signal ? { signal } : {}))
    .items;
}

const SurrenderRequestSchema = z.object({ requestId: z.string().min(1), requestedAt: z.iso.datetime() });
export type SurrenderRequest = z.infer<typeof SurrenderRequestSchema>;

/** Asks the carrier to take the title back. Nothing is signed and nothing changes on Cardano yet. */
export async function requestSurrender(titleId: string, idempotencyKey: string): Promise<SurrenderRequest> {
  return SurrenderRequestSchema.parse(
    await post<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/surrender`, {}, { idempotencyKey }),
  );
}

/** A Surrender has the shape of every transaction built for the wallet. */
export const SurrenderTransactionSchema = BuyTransactionSchema;
export type SurrenderTransaction = z.infer<typeof SurrenderTransactionSchema>;

/**
 * Asks the platform for the Surrender the wallet is to sign. The platform is told nothing about
 * the wallet: the fee sponsor pays, so no output of the wallet is needed.
 */
export async function buildSurrenderTransaction(
  titleId: string,
  idempotencyKey: string,
): Promise<SurrenderTransaction> {
  return SurrenderTransactionSchema.parse(
    await post<unknown>(
      `/v1/titles/${encodeURIComponent(titleId)}/surrender-transaction`,
      {},
      { idempotencyKey },
    ),
  );
}
