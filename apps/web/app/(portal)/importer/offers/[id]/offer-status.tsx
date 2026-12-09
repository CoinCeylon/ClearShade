"use client";

import {
  buttonClass,
  ErrorState,
  LoadingState,
  Notice,
  PrivacyLabel,
  Stepper,
  type Step,
} from "@clearshade/ui";
import Link from "next/link";

import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TransactionStatus } from "@/components/transaction-status";
import { bankLabel } from "@/lib/api/financing";
import type { Offer } from "@/lib/api/offers";
import { ApiError, explainError } from "@/lib/api/problem";
import { formatDateTime } from "@/lib/format";
import { useWallet } from "@/lib/wallet/provider";

import { isOpen, linkClass, OfferBadge, OfferFacts, offerName, useNow, useOffer } from "../../offer-parts";
import { payHref } from "../offers-screen";

/*
 * Mode A: the importer pays through its bank, and the banks release the title (DESIGN §7.2, issue
 * #47). The importer's wallet signs nothing here. It only receives, so this page follows the sale:
 * the bank's confirmation, the seller's, and the release on Cardano.
 *
 * Everything comes from the offer as the platform states it, read again every few seconds. The
 * price and the terms are with the banks and are not shown: Cardano has only their hash.
 */

/** The steps of a bank-confirmed sale, as far as the offer says they have come. */
export function saleSteps(offer: Offer, now: number): Step[] {
  const bank = offer.buyerBank ? bankLabel(offer.buyerBank) : null;
  const sold = offer.status === "sold";
  const releasing = offer.releaseTransactionId !== undefined;
  // A later step that is done proves the earlier ones, even if the platform left their time out.
  const received = offer.fundsConfirmedAt !== undefined || releasing || sold;
  const paid = offer.paymentConfirmedAt !== undefined || received;
  // An offer that has ended without a sale goes no further: no step is under way.
  const live = releasing || isOpen(offer, now);

  const done = [paid, paid, received, sold];
  const first = done.indexOf(false);
  const status = (index: number): Step["status"] =>
    done[index] ? "done" : live && index === first ? "current" : "upcoming";

  return [
    {
      id: "pay",
      label: bank ? `Pay through your bank, ${bank}` : "Pay through your bank",
      status: status(0),
      detail: "The price and the terms are with the banks. ClearShade does not see the payment.",
    },
    {
      id: "bank",
      label: "Your bank confirmed the payment",
      status: status(1),
      ...(offer.paymentConfirmedAt ? { detail: formatDateTime(offer.paymentConfirmedAt) } : {}),
    },
    {
      id: "seller",
      label: "The seller confirmed receipt",
      status: status(2),
      ...(offer.fundsConfirmedAt ? { detail: formatDateTime(offer.fundsConfirmedAt) } : {}),
    },
    {
      id: "release",
      label: sold
        ? "Released: your wallet’s key holds the title"
        : "The title is released to your wallet’s key",
      status: status(3),
      ...(sold ? {} : { detail: "Your bank asks for the release. You sign nothing." }),
    },
  ];
}

export function OfferStatusScreen({ id }: { id: string }) {
  const offer = useOffer(id);
  const now = useNow();

  return (
    <PortalPage>
      <PageMasthead title="Offer status">
        <p>
          <Link href="/importer/offers" className={linkClass}>
            <span className="sr-only">Back to</span> Offers
          </Link>
        </p>
        <p>
          A sale settled through your bank. The title is released to your wallet once your bank and the seller
          have confirmed the payment.
        </p>
      </PageMasthead>

      {offer.data ? (
        <Body offer={offer.data} now={now} />
      ) : offer.isError ? (
        offer.error instanceof ApiError && offer.error.status === 404 ? (
          <section aria-labelledby="missing-heading" className="panel grid content-start gap-4 p-6 sm:p-7">
            <h2 id="missing-heading" className="type-title text-xl">
              No such offer
            </h2>
            <p className="text-muted">
              There is no offer with this ID for your organisation. Check the address, or find the offer in
              the list.
            </p>
            <p>
              <Link href="/importer/offers" className={linkClass}>
                Your offers
              </Link>
            </p>
          </section>
        ) : (
          <Failure error={offer.error} retry={() => void offer.refetch()} />
        )
      ) : (
        <LoadingState label="Loading the offer" className="panel" />
      )}
    </PortalPage>
  );
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The offer could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry: retry } : {})}
    />
  );
}

function Body({ offer, now }: { offer: Offer; now: number }) {
  const { connection } = useWallet();
  const name = offerName(offer);
  const sold = offer.status === "sold";
  const ended = !sold && offer.releaseTransactionId === undefined && !isOpen(offer, now);
  const otherKey = connection !== undefined && connection.keyHash !== offer.buyer.keyHash;

  return (
    <>
      <section
        aria-labelledby="offer-heading"
        className="panel grid grid-cols-[minmax(0,1fr)] content-start gap-4 p-6 sm:p-7"
      >
        <h2 id="offer-heading" className="type-title text-xl">
          {name}
        </h2>
        <div className="-mt-2">
          <OfferBadge offer={offer} now={now} />
        </div>
        <dl className="grid">
          <OfferFacts offer={offer} now={now} />
          {offer.settlement === "bank_confirmed" ? (
            <>
              <Fact term="Price and terms">
                <p className="text-ink">Held by the banks</p>
                <PrivacyLabel kind="off-chain" />
              </Fact>
              {offer.termsHash ? (
                <Fact term="Hash of the terms">
                  <Hex>{offer.termsHash}</Hex>
                  <PrivacyLabel kind="public-cardano" />
                  <Note>Cardano holds this hash, and the key of your bank. It does not hold the terms.</Note>
                </Fact>
              ) : null}
            </>
          ) : null}
        </dl>
      </section>

      {offer.settlement !== "bank_confirmed" ? (
        <section aria-labelledby="swap-heading" className="panel grid content-start gap-4 p-6 sm:p-7">
          <h2 id="swap-heading" className="type-title text-xl">
            Paid on Cardano
          </h2>
          <p className="max-w-[60ch] text-muted">
            This offer is not settled through a bank. You pay in tUSD-D with your own wallet and receive the
            title in the same transaction.
          </p>
          <p>
            <Link href={payHref(offer.id)} className={buttonClass("primary", "md")}>
              {sold || offer.buyTransactionId ? "View status" : "Pay and receive title"}
            </Link>
          </p>
        </section>
      ) : (
        <section aria-labelledby="progress-heading" className="panel grid content-start gap-5 p-6 sm:p-7">
          <h2 id="progress-heading" className="type-title text-xl">
            Progress
          </h2>
          {ended ? (
            <Notice tone="refused" role="status">
              <strong className="font-semibold">
                {offer.status === "cancelled"
                  ? "The seller has withdrawn this offer."
                  : "This offer has run out."}
              </strong>{" "}
              The title was not released. If you have paid, speak to your bank.
            </Notice>
          ) : null}
          {otherKey && !ended ? (
            <Notice>
              This offer names another key than the connected wallet’s. The title is released to the key the
              offer names.
            </Notice>
          ) : null}
          <Stepper label={`Progress of the sale of ${name}`} steps={saleSteps(offer, now)} />

          {offer.releaseTransactionId ? (
            <div className="grid gap-2">
              <h3 className="font-semibold text-ink">The release on Cardano</h3>
              <TransactionStatus transactionId={offer.releaseTransactionId} label="Release" />
            </div>
          ) : null}

          {sold ? (
            <Notice tone="ok" role="status" className="grid justify-items-start gap-2">
              <p>
                <strong className="font-semibold">The title is yours.</strong> Cardano now names your wallet’s
                key as its holder.
              </p>
              <p className="flex flex-wrap gap-x-5 gap-y-2">
                <Link href="/importer/titles" className={linkClass}>
                  My titles
                </Link>
                <Link href={`/verify/${offer.titleId}`} className={linkClass}>
                  Verify this title on Cardano
                </Link>
              </p>
            </Notice>
          ) : null}
        </section>
      )}
    </>
  );
}
