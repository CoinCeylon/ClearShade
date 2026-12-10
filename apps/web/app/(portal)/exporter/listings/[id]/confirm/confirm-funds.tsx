"use client";

import { Button, Checkbox, ErrorState, LoadingState, Notice } from "@clearshade/ui";
import { useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TitlePanel } from "@/components/title-panels";
import { TransactionStatus } from "@/components/transaction-status";
import { confirmFunds, type Listing } from "@/lib/api/listings";
import { ApiError, explainError } from "@/lib/api/problem";
import { formatDateTime } from "@/lib/format";

import { EXPORTER_KEY } from "../../../exporter-labels";
import { ListingFacts, listingKey, listingSentence, useListing } from "../../../listing-parts";
import { linkClass, titleHref } from "../../../titles/[id]/title-parts";

/*
 * Mode A: the seller says the buyer's money has arrived (DESIGN §7.2, §5.4 `ConfirmRelease`).
 *
 * This is the one step of a bank-confirmed sale that the seller cannot take back: it lets the
 * platform's custody sign the release for the seller when the buyer's bank asks. So the page says
 * that first, asks for a tick, and sends only then. What it sends is an intent, not a transaction;
 * the release shows here once the buyer's bank has asked for it.
 */

export function ConfirmFunds({ id }: { id: string }) {
  const listing = useListing(id);

  return (
    <PortalPage>
      <PageMasthead title="Confirm funds received">
        {listing.data ? (
          <p>
            <Link href={titleHref(listing.data.titleId)} className={linkClass}>
              {/* The space sits outside the hidden words, so every screen reader keeps it. */}
              <span className="sr-only">Back to</span> Bill{" "}
              <span className="type-figures">{listing.data.blNumber}</span>
            </Link>
          </p>
        ) : null}
        <p>For a sale that the banks settle: say here that the buyer’s payment is in your account.</p>
      </PageMasthead>

      {listing.data ? (
        <Body listing={listing.data} />
      ) : listing.isError ? (
        listing.error instanceof ApiError && listing.error.status === 404 ? (
          <TitlePanel id="missing-heading" heading="No such listing">
            <p className="text-muted">
              There is no listing with this ID among your organisation’s sales. Check the address, or find the
              sale in the list.
            </p>
            <p>
              <Link href="/exporter/sales" className={linkClass}>
                Your sales
              </Link>
            </p>
          </TitlePanel>
        ) : (
          <Failure error={listing.error} retry={() => void listing.refetch()} />
        )
      ) : (
        <LoadingState label="Loading the listing" className="panel" />
      )}
    </PortalPage>
  );
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The listing could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry: retry } : {})}
    />
  );
}

/** Why there is nothing to confirm on this listing, or null when the confirmation is due. */
export function confirmBlock(listing: Pick<Listing, "settlement" | "status">): string | null {
  if (listing.settlement !== "bank_confirmed")
    return "This sale settles on Cardano: the buyer pays and receives the title in one transaction. There is nothing to confirm.";
  switch (listing.status) {
    case "open":
      return null;
    case "awaiting_lender":
    case "pending":
      return "The title is not listed yet. The confirmation opens once the listing is on Cardano.";
    case "expired":
      return "The offer has expired, so the title can no longer be released under it. Cancel the listing and list the title again.";
    case "cancelled":
      return "This listing was cancelled.";
    default:
      return "This listing is not open.";
  }
}

function Body({ listing }: { listing: Listing }) {
  const queryClient = useQueryClient();
  const [agreed, setAgreed] = useState(false);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{
    message: string;
    detail?: string | undefined;
    safe: boolean;
  } | null>(null);
  // One idempotency key for the confirmation, kept across retries.
  const key = useRef<string | null>(null);
  const progressHeading = useRef<HTMLHeadingElement>(null);
  const justConfirmed = useRef(false);

  const confirmedAt = listing.fundsConfirmedAt;
  const sold = listing.status === "sold";
  const releaseId = listing.releaseTransactionId;
  useEffect(() => {
    // After confirming, the keyboard and the screen reader go to where the release is followed.
    if (confirmedAt && justConfirmed.current) {
      justConfirmed.current = false;
      progressHeading.current?.focus();
    }
  }, [confirmedAt]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    // Nothing is sent without the tick: the button is off without it, and so is this.
    if (sending || !agreed) return;
    setFailure(null);
    key.current ??= crypto.randomUUID();
    setSending(true);
    try {
      const { fundsConfirmedAt } = await confirmFunds(listing.id, key.current);
      key.current = null;
      justConfirmed.current = true;
      queryClient.setQueryData(listingKey(listing.id), { ...listing, fundsConfirmedAt });
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, detail: explained.detail, safe: explained.retry === "safe" });
    } finally {
      setSending(false);
    }
  }

  const blocked = sold || confirmedAt ? null : confirmBlock(listing);

  return (
    <>
      {sold || confirmedAt ? (
        <section aria-labelledby="release-heading" className="panel grid gap-4 p-6 sm:p-8">
          <h2
            id="release-heading"
            ref={progressHeading}
            tabIndex={-1}
            className="type-title rounded-sm text-xl"
          >
            {sold ? "Title released to the buyer" : "Funds confirmed"}
          </h2>
          <div role="status" aria-live="polite" className="grid gap-2">
            {confirmedAt ? (
              <p>
                You confirmed the funds on <time dateTime={confirmedAt}>{formatDateTime(confirmedAt)}</time>.
              </p>
            ) : null}
            <p>
              {sold
                ? listingSentence(listing)
                : releaseId
                  ? "The buyer’s bank has asked for the release. ClearShade signed it for you, as you confirmed."
                  : "Waiting for the buyer’s bank to ask for the release. Nothing is on Cardano yet, and you do not need to stay on this page."}
            </p>
          </div>
          {releaseId ? (
            <TransactionStatus key={releaseId} transactionId={releaseId} label="Release title" />
          ) : null}
        </section>
      ) : blocked ? (
        <TitlePanel id="confirm-heading" heading="Nothing to confirm">
          <p className="text-muted">{blocked}</p>
          <p>
            <Link href={titleHref(listing.titleId)} className={linkClass}>
              Back to the title
            </Link>
          </p>
        </TitlePanel>
      ) : (
        <TitlePanel id="confirm-heading" heading="Confirmation">
          <form onSubmit={(event) => void submit(event)} noValidate className="grid max-w-3xl gap-5">
            <Notice id="confirm-warning">
              <strong className="font-semibold">Confirm only after the money is in your account.</strong> Your
              confirmation lets ClearShade sign the release of this title to the buyer for you. Once the
              release is on Cardano it cannot be undone.
            </Notice>
            <label htmlFor="confirm-agreed" className="flex items-start gap-3 font-medium text-ink">
              <Checkbox
                id="confirm-agreed"
                checked={agreed}
                aria-describedby="confirm-warning"
                onChange={(event) => setAgreed(event.target.checked)}
                className="mt-0.5"
              />
              <span>The buyer’s payment for this title is in my organisation’s account.</span>
            </label>

            {failure ? (
              <Notice tone="refused" role="alert" className="grid gap-1">
                <p>
                  <strong className="font-semibold">Your confirmation was not recorded.</strong>{" "}
                  {failure.message}
                </p>
                {failure.detail ? <p className="text-sm">{failure.detail}</p> : null}
                {failure.safe ? <p className="text-sm">Sending again will not confirm twice.</p> : null}
              </Notice>
            ) : null}

            <div className="grid justify-items-start gap-2">
              <Button
                type="submit"
                busy={sending}
                disabled={!agreed}
                aria-describedby={agreed ? undefined : "confirm-blocked"}
              >
                {failure ? "Confirm again" : "Confirm funds received"}
              </Button>
              {agreed ? null : (
                <p id="confirm-blocked" className="text-sm text-muted">
                  Tick the box above to confirm.
                </p>
              )}
            </div>
          </form>
        </TitlePanel>
      )}

      <TitlePanel id="listing-heading" heading="The listing">
        <ListingFacts listing={listing} />
      </TitlePanel>
    </>
  );
}
