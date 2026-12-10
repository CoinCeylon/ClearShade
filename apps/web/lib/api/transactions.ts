import { z } from "zod";

import { api } from "./client";

/*
 * One on-chain action as the platform tracks it, from built to confirmed.
 *
 * TODO(#32): the shape issue #35 asks #32 for. Confirm it against the OpenAPI when #32 lands.
 */

export const TX_STATUSES = ["built", "signed", "submitted", "confirmed", "expired", "failed"] as const;
export type TxStatus = (typeof TX_STATUSES)[number];

/** States a transaction never leaves. Polling stops at one of these. */
export const FINAL_TX_STATUSES: readonly TxStatus[] = ["confirmed", "expired", "failed"];

export const TransactionSchema = z.object({
  id: z.string(),
  purpose: z.string(),
  status: z.enum(TX_STATUSES),
  txHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  requiredSigners: z.array(z.object({ role: z.string(), signed: z.boolean() })).default([]),
  validTo: z.iso.datetime().optional(),
  confirmations: z.object({ have: z.number().int().min(0), need: z.number().int().min(1) }).optional(),
  error: z
    .object({
      title: z.string(),
      detail: z.string().optional(),
      /** The Cardano node's own words when it refused the transaction. Shown as they are. */
      nodeMessage: z.string().optional(),
    })
    .optional(),
});
export type Transaction = z.infer<typeof TransactionSchema>;

export async function getTransaction(id: string, signal?: AbortSignal): Promise<Transaction> {
  return TransactionSchema.parse(
    await api<unknown>(`/v1/transactions/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}
