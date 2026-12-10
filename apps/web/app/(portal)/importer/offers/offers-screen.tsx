"use client";

import { buttonClass, EmptyState, ErrorState, LoadingState, PrivacyLabel } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { CopyButton } from "@/components/copy-button";
import { Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import type { Offer } from "@/lib/api/offers";
import { explainError } from "@/lib/api/problem";
import { getLinkedWallet } from "@/lib/api/wallet";
import { useWallet } from "@/lib/wallet/provider";

import {
  ConnectFirst,
  isOpen,
  linkClass,
  OfferBadge,
  OfferFacts,
  offerName,
  useNow,
  useOffers,
} from "../offer-parts";
import { LINKED_WALLET_KEY } from "../wallet-screen";

/*
 * The importer's offers (DESIGN §11.1, issue #47): the listings on Cardano that name the connected
 * wallet's key as their buyer.
 *
 * An offer on Cardano names a key, not a company, so the list is asked for by key and changes with
 * the wallet. What is shown here is what the platform says about each offer. It decides nothing:
 * before the wallet signs, the pay page reads the listing from Cardano and checks the payment
 * against that.
 */

export const payHref = (offerId: string) => `/importer/offers/${encodeURIComponent(offerId)}/pay`;
/** Mode A: where a sale settled through the bank is followed. */
export const statusHref = (offerId: string) => `/importer/offers/${encodeURIComponent(offerId)}`;

export function OffersScreen() {
  const { connection } = useWallet();

  return (
    <PortalPage>
      <PageMasthead title="Offers">
        <p>
          Titles that sellers have offered to your wallet. An offer on Cardano names a key, so this list
          belongs to the wallet that is connected.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {connection ? (
        <OfferList keyHash={connection.keyHash} />
      ) : (
        <ConnectFirst>
          Offers are addressed to a wallet’s key. Connect Lace or Eternl to see yours.
        </ConnectFirst>
      )}
    </PortalPage>
  );
}

function OfferList({ keyHash }: { keyHash: string }) {
  const offers = useOffers(keyHash);
  const now = useNow();

  if (!offers.data) {
    if (offers.isError) {
      const explained = explainError(offers.error);
      return (
        <ErrorState
          title="The offers could not be loaded"
          message={explained.message}
          requestId={explained.requestId}
          {...(explained.retry === "safe" ? { onRetry: () => void offers.refetch() } : {})}
        />
      );
    }
    return <LoadingState label="Loading the offers for this wallet" className="panel" />;
  }

  if (offers.data.length === 0) return <NoOffers keyHash={keyHash} />;

  return (
    <ul className="grid gap-6">
      {offers.data.map((offer) => (
        <li key={offer.id}>
          <OfferCard offer={offer} now={now} />
        </li>
      ))}
    </ul>
  );
}

function NoOffers({ keyHash }: { keyHash: string }) {
  // A seller who picks your organisation by name offers to the key of the wallet it has linked.
  const linked = useQuery({ queryKey: LINKED_WALLET_KEY, queryFn: ({ signal }) => getLinkedWallet(signal) });
  const linkedElsewhere = linked.data !== undefined && linked.data?.keyHash !== keyHash;

  return (
    <EmptyState title="No offers for this wallet">
      <p>Share your key hash with the seller. An offer made to it shows here once it is on Cardano.</p>
      <p className="mt-3">
        <Hex>{keyHash}</Hex>
      </p>
      <p className="mt-3">
        <CopyButton value={keyHash} label="Copy key hash" copied="Key hash copied" />
      </p>
      {linkedElsewhere ? (
        <p className="mt-4">
          {linked.data
            ? "Your organisation has linked another wallet. A seller who chooses your organisation by name offers to that wallet’s key."
            : "This wallet is not linked to your organisation. A seller who chooses your organisation by name can only offer to a linked wallet."}{" "}
          <Link href="/importer" className={linkClass}>
            Link this wallet on the Wallet page
          </Link>
        </p>
      ) : null}
    </EmptyState>
  );
}

function OfferCard({ offer, now }: { offer: Offer; now: number }) {
  const headingId = `offer-${offer.id}`;
  const name = offerName(offer);

  return (
    <article aria-labelledby={headingId} className="panel grid grid-cols-[minmax(0,1fr)] gap-4 p-6 sm:p-7">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={headingId} className="type-title mr-auto text-xl break-words">
          {name}
        </h2>
        <OfferBadge offer={offer} now={now} />
      </div>
      <dl className="grid">
        <OfferFacts offer={offer} now={now} />
      </dl>
      <OfferAction offer={offer} now={now} name={name} />
    </article>
  );
}

function OfferAction({ offer, now, name }: { offer: Offer; now: number; name: string }) {
  const viewStatus = (href: string) => (
    <p>
      <Link href={href} className={buttonClass("secondary", "md")}>
        View status<span className="sr-only">: {name}</span>
      </Link>
    </p>
  );
  if (offer.status === "sold") {
    if (offer.settlement === "bank_confirmed") return viewStatus(statusHref(offer.id));
    return offer.buyTransactionId ? (
      viewStatus(payHref(offer.id))
    ) : (
      <Note>The title is held by your wallet’s key.</Note>
    );
  }
  // A release that is under way is followed even past the offer's time.
  if (offer.settlement === "bank_confirmed" && offer.releaseTransactionId)
    return viewStatus(statusHref(offer.id));
  if (!isOpen(offer, now)) {
    return (
      <Note>
        {offer.status === "open" || offer.status === "expired"
          ? "This offer has run out. Ask the seller for a new one."
          : "This offer is no longer open."}
      </Note>
    );
  }
  if (offer.settlement === "atomic_swap") {
    return (
      <p>
        <Link href={payHref(offer.id)} className={buttonClass("primary", "md")}>
          {offer.buyTransactionId ? "View status" : "Pay and receive title"}
          <span className="sr-only">: {name}</span>
        </Link>
      </p>
    );
  }
  return (
    <>
      <Note>
        {offer.paymentConfirmedAt
          ? "Your bank has confirmed the payment. The title is released once the seller confirms receipt."
          : "Pay through your bank. Your bank confirms the payment, and the title is then released to this wallet."}
      </Note>
      {viewStatus(statusHref(offer.id))}
    </>
  );
}
