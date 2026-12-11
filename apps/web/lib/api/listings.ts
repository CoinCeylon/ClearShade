import { z } from "zod";

import { api, post } from "./client";
import { BankSchema } from "./financing";

/*
 * Offering a title for sale (DESIGN §5.4, §7.2, issue #43).
 *
 * Mode B, `atomic_swap`: the buyer pays in tUSD-D on Cardano and receives the title in the same
 * transaction. The price is public. Mode A, `bank_confirmed`: the buyer pays through its bank and
 * the banks release the title. Cardano gets only a hash of the terms.
 *
 * The request body, the answers, `GET /v1/listings/{id}` and the exporter's `confirm-funds` are
 * the shapes the API gives (#43, docs/API.md).
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const SETTLEMENTS = ["atomic_swap", "bank_confirmed"] as const;
export type Settlement = (typeof SETTLEMENTS)[number];

/**
 * tUSD-D has no decimals fixed anywhere yet, so a price is whole tUSD-D.
 * TODO(#9, #43): set this to the token's decimals when they are decided.
 */
export const TUSD_D_DECIMALS = 0;

export const ListingSchema = z.object({
  id: z.string(),
  titleId: hex32,
  blNumber: z.string(),
  settlement: z.enum(SETTLEMENTS),
  /**
   * `awaiting_lender`: proposed, nothing on Cardano yet. `pending`: being listed. `open`. `expired`:
   * past its time but still on Cardano until cancelled. `cancelled`. `sold`. Any other word is
   * shown as it is.
   */
  status: z.string(),
  /** Whether the title was pledged when it was listed: then its lender is party to the sale. */
  pledged: z.boolean().default(false),
  buyer: z.object({ name: z.string().optional(), keyHash: z.string().regex(/^[0-9a-f]{56}$/) }),
  /**
   * Mode A: the buyer's bank, as the seller named it: its organisation's ID and its display name
   * ("Bank C (Hamburg)"). Absent when the platform does not know which member bank the key is.
   */
  buyerBank: BankSchema.optional(),
  /** Mode B: tUSD-D base units, as a string of digits. */
  price: z.string().regex(/^\d+$/).optional(),
  /** Mode A: the hash of the terms. The terms themselves are never sent to this app. */
  termsHash: hex32.optional(),
  createdAt: z.iso.datetime().optional(),
  expiresAt: z.iso.datetime(),
  /** Mode A: when the seller said the money had arrived. */
  fundsConfirmedAt: z.iso.datetime().optional(),
  /** The listing's latest transaction: the one under way, or the last one that finished. */
  transactionId: z.string().optional(),
  /** Mode A: the release, once the buyer's bank has asked for it. */
  releaseTransactionId: z.string().optional(),
});
export type Listing = z.infer<typeof ListingSchema>;

/** A listing that can still lead to a sale, or still holds the title on Cardano. */
export const isLive = (listing: Pick<Listing, "status">) =>
  listing.status !== "cancelled" && listing.status !== "sold";

/** The caller's own listings, newest first; with a title, only that title's. */
export async function listOwnListings(titleId?: string, signal?: AbortSignal): Promise<Listing[]> {
  const query = titleId ? `&titleId=${encodeURIComponent(titleId)}` : "";
  return z
    .object({ items: z.array(ListingSchema) })
    .parse(await api<unknown>(`/v1/listings?seller=me${query}`, signal ? { signal } : {})).items;
}

export async function getListing(id: string, signal?: AbortSignal): Promise<Listing> {
  return ListingSchema.parse(
    await api<unknown>(`/v1/listings/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}

/** Who the title is offered to: an organisation on the platform, or a key hash pasted by hand. */
export type Buyer = { buyerOrganisationId: string } | { buyerKeyHash: string };

/**
 * The terms of a bank-confirmed sale of a title that is NOT pledged. The platform hashes them; the
 * operator therefore sees them (DESIGN §7.2). For a pledged title they are never sent here.
 */
export type ModeATermsInput = {
  /** Minor units of `currency`. */
  price: number;
  lender_amount: 0;
  currency: string;
  remittance_account: string;
};

export type ListingCreate = Buyer &
  (
    | { settlement: "atomic_swap"; price: string; expiresAt: number }
    | {
        settlement: "bank_confirmed";
        buyerBankOrganisationId: string;
        expiresAt: number;
        terms?: ModeATermsInput;
      }
  );

export const ListingStartedSchema = z.object({
  listingId: z.string(),
  status: z.string().optional(),
  /** Absent for a pledged title: nothing is built until its lender approves. */
  transactionId: z.string().optional(),
});
export type ListingStarted = z.infer<typeof ListingStartedSchema>;

export async function createListing(
  titleId: string,
  listing: ListingCreate,
  idempotencyKey: string,
): Promise<ListingStarted> {
  return ListingStartedSchema.parse(
    await post<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/listings`, listing, { idempotencyKey }),
  );
}

/** Cancels a listing. One that is still waiting for the lender is closed without a transaction. */
export async function cancelListing(
  id: string,
  idempotencyKey: string,
): Promise<{ transactionId?: string | undefined }> {
  return z
    .object({ transactionId: z.string().optional() })
    .parse(await post<unknown>(`/v1/listings/${encodeURIComponent(id)}/cancel`, {}, { idempotencyKey }));
}

/**
 * Mode A: the seller says the money is in its account. This records an intent, not a transaction:
 * it lets the platform's custody sign the release for the seller when the buyer's bank asks.
 */
export async function confirmFunds(
  id: string,
  idempotencyKey: string,
): Promise<{ fundsConfirmedAt: string }> {
  return z
    .object({ fundsConfirmedAt: z.iso.datetime() })
    .parse(
      await post<unknown>(
        `/v1/listings/${encodeURIComponent(id)}/confirm-funds`,
        { confirmed: true },
        { idempotencyKey },
      ),
    );
}
