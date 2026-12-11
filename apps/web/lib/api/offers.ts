import { z } from "zod";

import { api, post } from "./client";
import { ListingSchema } from "./listings";

/*
 * A listing as its buyer sees it, and the two calls that pay for one (issue #47).
 *
 * `buy-transaction` and `witnesses` are in DESIGN §8.2. The two reads are not:
 *   GET /v1/listings?buyer=<keyHash>   the listings on Cardano addressed to a payment key
 *   GET /v1/listings/{id}              one of them, read by its buyer
 * These are the shapes the API gives (#43, docs/API.md). The lender is in none of them.
 *
 * Nothing the platform says here decides what the importer pays. The pay screen reads the listing
 * from Cardano and checks the transaction against that (lib/wallet/check-buy-tx.ts); the figures
 * below only say which offers to show.
 */

const digits = z.string().regex(/^\d+$/);

export const OfferSchema = ListingSchema.omit({ blNumber: true }).extend({
  /**
   * Given only when the seller named the caller's organisation. An offer made to a key hash alone
   * comes without it: the seller did not say whose key it is, so the bill is not told.
   */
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
  /** The transaction's ID on Cardano. The wallet's check works it out from the bytes itself. */
  txHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  validTo: z.iso.datetime(),
});
export type BuyTransaction = z.infer<typeof BuyTransactionSchema>;

/**
 * Asks the platform to build the Buy for this wallet. The body is the change address and the
 * wallet's other addresses, and nothing else: the platform reads the wallet's outputs and picks its
 * collateral from Cardano itself, and refuses a body that carries either.
 */
export async function buildBuyTransaction(
  listingId: string,
  wallet: { changeAddress: string; usedAddresses: string[] },
  idempotencyKey: string,
): Promise<BuyTransaction> {
  return BuyTransactionSchema.parse(
    await post<unknown>(`/v1/listings/${encodeURIComponent(listingId)}/buy-transaction`, buyBody(wallet), {
      idempotencyKey,
    }),
  );
}

/** The API takes 50 other addresses at most. A wallet with more is still read through the first 50. */
export const MAX_USED_ADDRESSES = 50;

/** The Buy request's body: exactly these two members, whatever else the wallet connection holds. */
export function buyBody(wallet: { changeAddress: string; usedAddresses: string[] }) {
  return {
    changeAddress: wallet.changeAddress,
    usedAddresses: wallet.usedAddresses.slice(0, MAX_USED_ADDRESSES),
  };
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
