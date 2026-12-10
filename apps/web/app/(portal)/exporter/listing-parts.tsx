"use client";

import { PrivacyLabel } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";

import { Fact, Hex, Note } from "@/components/facts";
import { TITLES_REFRESH_MS } from "@/components/title-list";
import { TransactionStatus } from "@/components/transaction-status";
import { bankLabel } from "@/lib/api/financing";
import { getListing, type Listing } from "@/lib/api/listings";
import { formatDateTime } from "@/lib/format";

import { formatTusd, ListingBadge, SETTLEMENT_LABEL } from "./exporter-labels";

/* How a listing is shown, wherever it appears: on its title, after it is made, and when it is confirmed. */

export const listingKey = (id: string) => ["exporter", "listing", id] as const;
/** While a listing is on its way to Cardano, or to its release, the page asks again this often. */
export const LISTING_POLL_MS = 3000;

/** Whether a listing is about to change without the seller doing anything. */
export const isMoving = (listing: Pick<Listing, "status" | "fundsConfirmedAt">) =>
  listing.status === "awaiting_lender" ||
  listing.status === "pending" ||
  (listing.status === "open" && listing.fundsConfirmedAt !== undefined);

/** One listing, re-read while something is about to change. `initial` saves the first request. */
export function useListing(id: string, initial?: Listing) {
  return useQuery({
    queryKey: listingKey(id),
    queryFn: ({ signal }) => getListing(id, signal),
    ...(initial ? { initialData: initial, staleTime: 0 } : {}),
    refetchInterval: (query) =>
      query.state.data && isMoving(query.state.data) ? LISTING_POLL_MS : TITLES_REFRESH_MS,
  });
}

/** Where a listing stands, in a sentence. */
export function listingSentence(listing: Listing): string {
  switch (listing.status) {
    case "awaiting_lender":
      return "Waiting for your lender to approve the terms. Nothing is on Cardano yet.";
    case "pending":
      return "The title is being listed on Cardano.";
    case "open":
      if (listing.settlement === "atomic_swap")
        return "Listed on Cardano. The buyer can pay and receive the title until the offer expires.";
      return listing.fundsConfirmedAt
        ? "You have confirmed the funds. Waiting for the buyer’s bank and the release on Cardano."
        : "Listed on Cardano. Confirm here once the buyer’s payment is in your account.";
    case "expired":
      return "The offer has expired. The title stays listed on Cardano until the listing is cancelled.";
    case "cancelled":
      return "The listing was cancelled.";
    case "sold":
      return "Sold. The buyer now holds the title.";
    default:
      return "The platform reports a status this page has no words for.";
  }
}

/** A listing's terms, each under the label for where it is recorded. */
export function ListingFacts({ listing }: { listing: Listing }) {
  const onChain = listing.status !== "awaiting_lender";
  return (
    <dl>
      <Fact term="How it settles">
        <p>{SETTLEMENT_LABEL[listing.settlement]}</p>
      </Fact>
      <Fact term="Buyer">
        {listing.buyer.name ? <p>{listing.buyer.name}</p> : null}
        <Hex>{listing.buyer.keyHash}</Hex>
        <Note>Cardano shows the buyer as this key, not by name.</Note>
      </Fact>
      {listing.buyerBank ? (
        <Fact term="Buyer’s bank">
          <p>{bankLabel(listing.buyerBank)}</p>
          <Note>Public on Cardano, as the bank’s member key.</Note>
        </Fact>
      ) : null}
      {listing.price ? (
        <Fact term="Price">
          <p className="type-figures">{formatTusd(listing.price)}</p>
          <PrivacyLabel kind="public-cardano" />
          {listing.pledged ? <Note>The lender’s share of it is public too. Your lender sets it.</Note> : null}
        </Fact>
      ) : null}
      {listing.settlement === "bank_confirmed" ? (
        <Fact term="Terms">
          {listing.termsHash ? (
            <>
              <Hex>{listing.termsHash}</Hex>
              <Note>Only this hash of the terms is on Cardano. The price is not.</Note>
            </>
          ) : (
            <Note>Your lender sends the hash of the agreed terms when it approves.</Note>
          )}
        </Fact>
      ) : null}
      <Fact term="Offer expires">
        <p>
          <time dateTime={listing.expiresAt}>{formatDateTime(listing.expiresAt)}</time>
        </p>
      </Fact>
      <Fact term="Status">
        <ListingBadge status={listing.status} />
        <Note>{onChain ? "Recorded on Cardano." : "A proposal, off-chain. Nothing is on Cardano yet."}</Note>
      </Fact>
    </dl>
  );
}

/** Follows one listing: where it stands, and its transaction when there is one. */
export function ListingProgress({ listing: initial }: { listing: Listing }) {
  const listing = useListing(initial.id, initial).data ?? initial;
  return (
    <div className="grid gap-4">
      <div role="status" aria-live="polite" className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <ListingBadge status={listing.status} />
        <p>{listingSentence(listing)}</p>
      </div>
      {listing.transactionId ? (
        <TransactionStatus key={listing.transactionId} transactionId={listing.transactionId} />
      ) : null}
    </div>
  );
}
