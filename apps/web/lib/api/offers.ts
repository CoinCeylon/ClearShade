import { z } from "zod";

import { api, post } from "./client";
import { ListingSchema } from "./listings";

/*
 * A listing as its buyer sees it, and the two calls that pay for one (issue #47).
 *
 * `buy-transaction` and `witnesses` are in DESIGN §8.2. The two reads are not:
 *   GET /v1/listings?buyer=<keyHash>   the listings on Cardano addressed to a payment key
 *   GET /v1/listings/{id}              one of them, read by its buyer
 * TODO(#43, #32): these shapes are proposals. Confirm them against the OpenAPI when they land.
 *
 * Nothing the platform says here decides what the importer pays. The pay screen reads the listing
 * from Cardano and checks the transaction against that (lib/wallet/check-buy-tx.ts); the figures
 * below only say which offers to show.
 */

const digits = z.string().regex(/^\d+$/);

export const OfferSchema = ListingSchema.omit({ blNumber: true }).extend({
  /** Given only when the offer is addressed to the caller's organisation by name. */
  blNumber: z.string().optional(),
  seller: z.object({ name: z.string().optional() }).optional(),
  /** Mode B: the part of the price that goes to the lender. tUSD-D base units. */
  lenderAmount: digits.optional(),
  /** Mode B: the buyer's own Buy, once its wallet has been offered one. */
  buyTransactionId: z.string().optional(),
  /** Mode A: when the buyer's bank said the payment was made. */
  paymentConfirmedAt: z.iso.datetime().optional(),
});
export type Offer = z.infer<typeof OfferSchema>;

/** The offers addressed to a payment key hash, newest first. */
export async function listOffers(keyHash: string, signal?: AbortSignal): Promise<Offer[]> {
  return z
    .object({ items: z.array(OfferSchema) })
    .parse(await api<unknown>(`/v1/listings?buyer=${encodeURIComponent(keyHash)}`, signal ? { signal } : {}))
    .items;
}

export async function getOffer(id: string, signal?: AbortSignal): Promise<Offer> {
  return OfferSchema.parse(
    await api<unknown>(`/v1/listings/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}

export const BuyTransactionSchema = z.object({
  transactionId: z.string().min(1),
  /** The unsigned transaction: CBOR, in hexadecimal. Read and checked before the wallet sees it. */
  unsignedTx: z
    .string()
    .regex(/^(?:[0-9a-f]{2})+$/)
    .max(64_000),
  validTo: z.iso.datetime(),
});
export type BuyTransaction = z.infer<typeof BuyTransactionSchema>;

/**
 * Asks the platform to build the Buy for this wallet. The platform reads the wallet's outputs
 * from Cardano itself; it is told only the wallet's addresses, which are public.
 */
export async function buildBuyTransaction(
  listingId: string,
  wallet: { changeAddress: string; usedAddresses: string[] },
  idempotencyKey: string,
): Promise<BuyTransaction> {
  return BuyTransactionSchema.parse(
    await post<unknown>(`/v1/listings/${encodeURIComponent(listingId)}/buy-transaction`, wallet, {
      idempotencyKey,
    }),
  );
}

/**
 * Sends the wallet's witness set for a transaction built for it. The witness set alone: the
 * transaction is never taken back from the wallet, so the platform submits the bytes it built.
 */
export async function sendWitness(
  transactionId: string,
  witnessSet: string,
  idempotencyKey: string,
): Promise<void> {
  await post<unknown>(
    `/v1/transactions/${encodeURIComponent(transactionId)}/witnesses`,
    { witnessSet },
    { idempotencyKey },
  );
}
