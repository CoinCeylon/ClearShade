"use client";

import { Badge, buttonClass, EmptyState, PrivacyLabel, type BadgeTone } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useState } from "react";

import { Fact, Hex, Note } from "@/components/facts";
import { getOffer, listOffers, type Offer } from "@/lib/api/offers";
import { formatDateTime, formatTusd, shortId, timeLeft } from "@/lib/format";

/* What the importer's Offers page and its pay page share (issue #47). */

export const linkClass = "rounded-sm font-medium text-ink underline underline-offset-4";

/** Everything cached about the importer's offers. A confirmed payment makes all of it stale. */
export const OFFERS_KEY = ["importer", "offers"] as const;
export const offerKey = (id: string) => [...OFFERS_KEY, "one", id] as const;

/** How often the offers are read again: one may arrive, sell or expire while the page is open. */
export const OFFERS_REFRESH_MS = 15_000;

/** The offers addressed to a key. A key is public, so it may be part of a cache key. */
export function useOffers(keyHash: string) {
  return useQuery({
    queryKey: [...OFFERS_KEY, "for", keyHash],
    queryFn: ({ signal }) => listOffers(keyHash, signal),
    refetchInterval: OFFERS_REFRESH_MS,
  });
}

/** One offer. With `enabled` false nothing is asked: a page without a wallet has no use for it. */
export function useOffer(id: string, enabled = true) {
  return useQuery({
    queryKey: offerKey(id),
    queryFn: ({ signal }) => getOffer(id, signal),
    refetchInterval: OFFERS_REFRESH_MS,
    enabled,
  });
}

/** The time now, read again every `everyMs`, so that a countdown moves. */
export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Shown on a wallet page that has no wallet to work with. */
export function ConnectFirst({ children }: { children: string }) {
  return (
    <EmptyState
      title="Connect your wallet first"
      action={
        <Link href="/importer" className={buttonClass("primary", "md")}>
          Go to Wallet
        </Link>
      }
    >
      <p>{children}</p>
    </EmptyState>
  );
}

/** Whether the offer can still be paid for or released: on Cardano, open, and not past its time. */
export const isOpen = (offer: Pick<Offer, "status" | "expiresAt">, now: number) =>
  offer.status === "open" && Date.parse(offer.expiresAt) > now;

const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  open: { label: "Open", tone: "accent" },
  expired: { label: "Expired", tone: "neutral" },
  cancelled: { label: "Withdrawn", tone: "neutral" },
  sold: { label: "Yours", tone: "ok" },
};

export function OfferBadge({ offer, now }: { offer: Pick<Offer, "status" | "expiresAt">; now: number }) {
  // The platform may not have noticed yet that the time has passed. The clock here has.
  const status = offer.status === "open" && !isOpen(offer, now) ? "expired" : offer.status;
  const words = STATUS[status] ?? { label: status, tone: "neutral" as const };
  return <Badge tone={words.tone}>{words.label}</Badge>;
}

/** What to call the offer: its bill, when the platform gave one, or else the start and end of the title ID. */
export function offerName(offer: Pick<Offer, "blNumber" | "titleId">): string {
  return offer.blNumber ? `Bill ${offer.blNumber}` : `Title ${shortId(offer.titleId)}`;
}

/** The two payments of a Mode B offer, as the platform states them. Null when it states no price. */
export function splitOf(offer: Pick<Offer, "price" | "lenderAmount">) {
  if (offer.price === undefined) return null;
  const price = BigInt(offer.price);
  const lender = BigInt(offer.lenderAmount ?? "0");
  if (lender > price) return null;
  return { price: String(price), lender: String(lender), seller: String(price - lender) };
}

/**
 * The lender is never named to the importer (issue #47): on Cardano it is a key used once, and
 * which bank holds it is not the importer's to know.
 */
export const LENDER = "the lender (one-time key)";

/** The facts of an offer, as the platform states them. Put inside a `<dl>`. */
export function OfferFacts({ offer, now }: { offer: Offer; now: number }) {
  const split = splitOf(offer);
  const left = timeLeft(Date.parse(offer.expiresAt) - now);
  return (
    <>
      <Fact term="Title ID">
        <Hex>{offer.titleId}</Hex>
      </Fact>
      {offer.seller?.name ? (
        <Fact term="Offered by">
          <p className="text-ink">{offer.seller.name}</p>
          <PrivacyLabel kind="off-chain" />
        </Fact>
      ) : null}
      {offer.settlement === "atomic_swap" ? (
        <Fact term="Price">
          {split ? (
            <>
              <p className="type-figures text-ink">{formatTusd(split.price)}</p>
              {split.lender !== "0" ? (
                <Note>
                  {formatTusd(split.lender)} to {LENDER}, {formatTusd(split.seller)} to the seller.
                </Note>
              ) : null}
            </>
          ) : (
            <p className="text-ink">Not stated</p>
          )}
          <PrivacyLabel kind="public-cardano" />
          <Note>You pay in tUSD-D on Cardano and receive the title in the same transaction.</Note>
        </Fact>
      ) : (
        <Fact term="Payment">
          <p className="text-ink">Through your bank{offer.buyerBank ? `: ${offer.buyerBank.name}` : ""}</p>
          <Note>
            The price and terms are with the banks. Cardano holds only a hash of them, and the title is
            released to your wallet when your bank confirms the payment.
          </Note>
        </Fact>
      )}
      <Fact term="Offer ends">
        <p className="text-ink">{formatDateTime(offer.expiresAt)}</p>
        {offer.status === "open" ? <Note>{left ? `${left} left` : "The time has run out."}</Note> : null}
      </Fact>
    </>
  );
}
