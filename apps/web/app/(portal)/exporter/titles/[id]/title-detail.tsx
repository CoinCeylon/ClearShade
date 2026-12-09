"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  buttonClass,
  Notice,
} from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead } from "@/components/page-masthead";
import { TITLES_REFRESH_MS } from "@/components/title-list";
import {
  BillOfLadingPanel,
  IndexedNote,
  TimelinePanel,
  TitleFrame,
  TitlePanel,
} from "@/components/title-panels";
import { TitleStatusBadges } from "@/components/title-status";
import { TransactionStatus } from "@/components/transaction-status";
import { DOCUMENT_TYPES, listDocuments } from "@/lib/api/documents";
import { listRecentEvents } from "@/lib/api/exporter";
import { bankLabel, listFinancingRequests } from "@/lib/api/financing";
import { cancelListing, isLive, listOwnListings, type Listing } from "@/lib/api/listings";
import { explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { formatDateTime } from "@/lib/format";
import { useSession } from "@/lib/session";

import { ActivityList, knownEvents } from "../../activity";
import {
  CheckBadge,
  declineReason,
  EXPORTER_KEY,
  FINANCING_REQUESTS_KEY,
  FinancingBadge,
  INSTRUMENT_LABEL,
} from "../../exporter-labels";
import { isMoving, ListingFacts, LISTING_POLL_MS, listingSentence } from "../../listing-parts";
import { awaitsFunds } from "../../sales/sales-list";
import { documentsKey } from "./documents/documents";
import { listingBlock, titleListingsKey } from "./listings/new/listing-form";
import { linkClass, PanelFailure, PanelLoading, titleHref, useTitleChecks } from "./title-parts";
import { TransferDialog, transferBlock } from "./transfer-dialog";

const PROGRESS_ID = "progress-heading";

export function ExporterTitle({ id }: { id: string }) {
  return (
    <TitleFrame
      id={id}
      backHref="/exporter/titles"
      missing="There is no title with this ID among the ones your organisation holds or has held. Check the address, or find the title in the list."
    >
      {(title) => <Body title={title} />}
    </TitleFrame>
  );
}

function Body({ title }: { title: TitleDetail }) {
  const session = useSession();
  // The transfer started from this page. It stays on show after it ends, so a refusal can be read.
  const [started, setStarted] = useState<string>();
  const transactionId = started ?? title.pendingTransactionId;

  // The portal has the session before any page is drawn; until then nothing is said about who holds what.
  const me = session.data?.organisation.id;
  const isHolder = me === title.holder.organisationId;
  const demoMode = session.data?.demoMode === true;

  // The title's sales. A sale waiting for the lender is not on Cardano, so only this list shows it.
  const listings = useQuery({
    queryKey: titleListingsKey(title.id),
    queryFn: ({ signal }) => listOwnListings(title.id, signal),
    enabled: me !== undefined,
    refetchInterval: (query) => (query.state.data?.some(isMoving) ? LISTING_POLL_MS : TITLES_REFRESH_MS),
  });
  const live = listings.data?.find(isLive);
  // A listing's transaction changes the title, so the title is read again when a new one appears.
  const queryClient = useQueryClient();
  const listingTx = live?.transactionId;
  useEffect(() => {
    if (listingTx) void queryClient.invalidateQueries({ queryKey: ["titles", "detail", title.id] });
  }, [listingTx, queryClient, title.id]);

  const blocked = transferBlock(title, {
    isHolder,
    demoMode,
    inProgress: title.pendingTransactionId !== undefined,
    saleProposed: live?.status === "awaiting_lender",
  });

  return (
    <>
      <PageMasthead title={`Bill ${title.blNumber}`}>
        <TitleStatusBadges title={title} />
        <p>
          {title.vessel.name}, voyage {title.voyage}. Carrier code {title.carrierCode}.
        </p>
      </PageMasthead>

      {transactionId ? (
        <TitlePanel id={PROGRESS_ID} heading="Transaction progress">
          <TransactionStatus key={transactionId} transactionId={transactionId} />
        </TitlePanel>
      ) : null}

      <TitlePanel id="on-chain-heading" heading="On Cardano" privacy="public-cardano">
        <dl>
          <Fact term="Title ID">
            <Hex>{title.id}</Hex>
            <CopyButton value={title.id} label="Copy the title ID" copied="Title ID copied" />
          </Fact>
          <Fact term="Status">
            <TitleStatusBadges title={title} />
            {title.status === "issuing" ? <Note>The issue transaction is not confirmed yet.</Note> : null}
          </Fact>
          <Fact term="Carrier code">
            <p className="type-figures">{title.carrierCode}</p>
          </Fact>
          <Fact term="Holder">
            {isHolder ? (
              <>
                <p>Your organisation</p>
                <Note>Cardano shows the holder as a key, not by name.</Note>
              </>
            ) : (
              <>
                <p>{title.holder.name}</p>
                {me ? <Note>Your organisation no longer holds this title.</Note> : null}
              </>
            )}
            {title.holder.keyHash ? <Hex>{title.holder.keyHash}</Hex> : null}
          </Fact>
          <Fact term="Pledge">
            {title.pledged ? (
              <>
                <p>Pledged</p>
                <Note>
                  The title is locked for a lender: it cannot be transferred, sold or surrendered without the
                  lender. Cardano shows the lender as a one-time key and never names it.
                </Note>
              </>
            ) : (
              <p>Not pledged</p>
            )}
          </Fact>
          <Fact term="Listing">
            <p>{title.listed ? "Listed for sale" : "Not listed"}</p>
          </Fact>
        </dl>

        <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-5">
          <Link href={`/verify/${title.id}`} className={buttonClass("secondary", "md")}>
            Check on Cardano
          </Link>
        </div>
        <IndexedNote title={title} />
      </TitlePanel>

      {me ? (
        <TitlePanel id="actions-heading" heading="Actions">
          <TransferDialog
            title={title}
            demoMode={demoMode}
            blocked={blocked}
            onStarted={setStarted}
            progressId={PROGRESS_ID}
          />
        </TitlePanel>
      ) : null}

      {me ? (
        <Sale
          title={title}
          isHolder={isHolder}
          listings={listings}
          onStarted={(id) => {
            setStarted(id);
            // The progress panel may not be drawn yet: wait for it, then take the focus there.
            requestAnimationFrame(() => document.getElementById(PROGRESS_ID)?.focus());
          }}
        />
      ) : null}
      <DocumentsAndCheck titleId={title.id} />
      <Financing title={title} isHolder={isHolder} />
      <BillOfLadingPanel title={title} />
      <Activity title={title} />
    </>
  );
}

/** The four trade documents and the latest check of them, with the way to both. */
function DocumentsAndCheck({ titleId }: { titleId: string }) {
  const documents = useQuery({
    queryKey: documentsKey(titleId),
    queryFn: ({ signal }) => listDocuments(titleId, signal),
  });
  const checks = useTitleChecks(titleId);
  const latest = checks.data?.[0];
  const uploaded = documents.data
    ? DOCUMENT_TYPES.filter((type) => documents.data.some((document) => document.type === type)).length
    : undefined;

  return (
    <TitlePanel id="documents-heading" heading="Documents and check" privacy="off-chain">
      {uploaded === undefined || checks.data === undefined ? (
        documents.isError || checks.isError ? (
          <PanelFailure
            what="The documents and checks"
            error={documents.error ?? checks.error}
            retry={() => void Promise.all([documents.refetch(), checks.refetch()])}
          />
        ) : (
          <PanelLoading what="the documents and checks" />
        )
      ) : (
        <dl>
          <Fact term="Trade documents">
            <p>
              {uploaded} of {DOCUMENT_TYPES.length} uploaded
            </p>
            {uploaded < DOCUMENT_TYPES.length ? (
              <Note>The check needs the invoice, the packing list, the bill of lading and the LC terms.</Note>
            ) : null}
          </Fact>
          <Fact term="Latest check">
            {latest ? (
              <>
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <CheckBadge check={latest} />
                  <time dateTime={latest.createdAt}>{formatDateTime(latest.createdAt)}</time>
                </p>
                <p>
                  <Link href={`${titleHref(titleId)}/checks/${latest.id}`} className={linkClass}>
                    Open the report
                  </Link>
                </p>
              </>
            ) : (
              <p className="text-muted">No check has been run yet.</p>
            )}
          </Fact>
        </dl>
      )}
      <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-5">
        <Link href={`${titleHref(titleId)}/documents`} className={buttonClass("secondary", "md")}>
          Documents and check
        </Link>
      </div>
      <Note>Stored encrypted, and shared only with the parties to this trade.</Note>
    </TitlePanel>
  );
}

/** The sale of this title: the listing under way, or the way to start one. */
function Sale({
  title,
  isHolder,
  listings,
  onStarted,
}: {
  title: TitleDetail;
  isHolder: boolean;
  listings: { data: Listing[] | undefined; isError: boolean; error: unknown; refetch: () => unknown };
  /** Called with the cancel transaction to follow. */
  onStarted: (transactionId: string) => void;
}) {
  const live = listings.data?.find(isLive);
  const last = listings.data?.[0];
  const blocked = listingBlock(title, isHolder);

  return (
    <TitlePanel id="sale-heading" heading="Sale">
      {listings.data === undefined ? (
        listings.isError ? (
          <PanelFailure what="The sale" error={listings.error} retry={() => void listings.refetch()} />
        ) : (
          <PanelLoading what="the sale" />
        )
      ) : live ? (
        <>
          <p role="status" aria-live="polite">
            {listingSentence(live)}
          </p>
          <ListingFacts listing={live} />
          {isHolder ? (
            <SaleActions
              listing={live}
              busy={title.pendingTransactionId !== undefined}
              onStarted={onStarted}
            />
          ) : null}
        </>
      ) : (
        <>
          {last ? (
            <p>{listingSentence(last)}</p>
          ) : (
            <p className="text-muted">This title is not offered for sale.</p>
          )}
          {blocked ? (
            isHolder ? (
              <Note>{blocked}</Note>
            ) : null
          ) : (
            <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-5">
              <Link href={`${titleHref(title.id)}/listings/new`} className={buttonClass("secondary", "md")}>
                List for sale
              </Link>
            </div>
          )}
        </>
      )}
    </TitlePanel>
  );
}

function SaleActions({
  listing,
  busy,
  onStarted,
}: {
  listing: Listing;
  /** Whether a transaction for this title is under way: then nothing else can be started. */
  busy: boolean;
  onStarted: (transactionId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ message: string; safe: boolean } | null>(null);
  // One idempotency key for the cancellation, kept across retries so a retry cannot cancel twice.
  const key = useRef<string | null>(null);

  const proposal = listing.status === "awaiting_lender";
  // Once the funds are confirmed the platform may sign the release at any moment.
  const confirmed = listing.fundsConfirmedAt !== undefined;
  const cancellable = !confirmed && (proposal || listing.status === "open" || listing.status === "expired");

  async function cancel() {
    if (sending) return;
    setFailure(null);
    key.current ??= crypto.randomUUID();
    setSending(true);
    try {
      const { transactionId } = await cancelListing(listing.id, key.current);
      key.current = null;
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
      void queryClient.invalidateQueries({ queryKey: ["titles"] });
      if (transactionId) onStarted(transactionId);
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, safe: explained.retry === "safe" });
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="grid gap-3 border-t border-line/70 pt-5">
      <div className="flex flex-wrap items-center gap-3">
        {awaitsFunds(listing) ? (
          <Link href={`/exporter/listings/${listing.id}/confirm`} className={buttonClass("primary", "md")}>
            Confirm funds received
          </Link>
        ) : null}
        {confirmed ? (
          <Link href={`/exporter/listings/${listing.id}/confirm`} className={buttonClass("secondary", "md")}>
            Follow the release
          </Link>
        ) : null}
        {cancellable ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="secondary" busy={sending} disabled={busy}>
                {proposal ? "Withdraw the sale" : "Cancel listing"}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent
              title={proposal ? "Withdraw this sale?" : "Cancel this listing?"}
              description={
                proposal
                  ? "Your lender has not approved it yet, so nothing is on Cardano and nothing has to be undone there."
                  : "The buyer can no longer buy the title. The cancellation is a Cardano transaction, and the title stays yours."
              }
            >
              <AlertDialogCancel className={buttonClass("secondary", "md")}>
                {proposal ? "Keep the sale" : "Keep the listing"}
              </AlertDialogCancel>
              <AlertDialogAction className={buttonClass("danger", "md")} onClick={() => void cancel()}>
                {proposal ? "Withdraw the sale" : "Cancel the listing"}
              </AlertDialogAction>
            </AlertDialogContent>
          </AlertDialog>
        ) : null}
      </div>
      {confirmed ? (
        <Note>You have confirmed the funds, so this listing can no longer be cancelled from here.</Note>
      ) : null}
      {failure ? (
        <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
          <p>
            <strong className="font-semibold">The listing was not cancelled.</strong> {failure.message}
          </p>
          {failure.safe ? (
            <Button variant="secondary" size="sm" onClick={() => void cancel()}>
              Try again<span className="sr-only">: cancel the listing</span>
            </Button>
          ) : null}
        </Notice>
      ) : null}
    </div>
  );
}

/**
 * Which banks the exporter asked to finance this shipment. The exporter knows this; the chain does
 * not. It is kept under an "Off-chain" label, apart from the pledge shown under "On Cardano".
 */
function Financing({ title, isHolder }: { title: TitleDetail; isHolder: boolean }) {
  const requests = useQuery({
    queryKey: FINANCING_REQUESTS_KEY,
    queryFn: ({ signal }) => listFinancingRequests(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  const mine = requests.data?.filter((request) => request.titleId === title.id);
  const canAsk =
    isHolder &&
    title.status !== "issuing" &&
    title.status !== "retired" &&
    title.status !== "surrender_requested";

  return (
    <TitlePanel id="financing-heading" heading="Financing requests" privacy="off-chain">
      {mine === undefined ? (
        requests.isError ? (
          <PanelFailure
            what="The financing requests"
            error={requests.error}
            retry={() => void requests.refetch()}
          />
        ) : (
          <PanelLoading what="the financing requests" />
        )
      ) : mine.length === 0 ? (
        <p className="text-muted">You have not asked a bank to finance this shipment.</p>
      ) : (
        <ul className="grid">
          {mine.map((request) => (
            <li
              key={request.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line/70 py-3.5"
            >
              <p className="font-medium text-ink">You asked {bankLabel(request.bank)} for financing</p>
              <FinancingBadge status={request.status} />
              <p className="text-sm text-muted">
                {INSTRUMENT_LABEL[request.instrument]}.{" "}
                <time dateTime={request.createdAt}>{formatDateTime(request.createdAt)}</time>
              </p>
              {declineReason(request) ? <p className="basis-full text-sm">{declineReason(request)}</p> : null}
            </li>
          ))}
        </ul>
      )}
      {canAsk ? (
        <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-5">
          <Link href={`${titleHref(title.id)}/financing/new`} className={buttonClass("secondary", "md")}>
            Request financing
          </Link>
        </div>
      ) : null}
      <Note>
        Which bank you asked is known to you, that bank and the platform. Cardano does not record it: a pledge
        there never names the lender. No loan amount is kept on the platform.
      </Note>
    </TitlePanel>
  );
}

/**
 * What has happened to this title, on Cardano and off it. If the platform's event list cannot be
 * read, the title's own on-chain history is shown in its place.
 */
function Activity({ title }: { title: TitleDetail }) {
  const events = useQuery({
    queryKey: ["exporter", "events", title.id],
    queryFn: ({ signal }) => listRecentEvents(title.id, signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  const known = events.data ? knownEvents(events.data) : undefined;

  if (known === undefined && events.isError) {
    return (
      <>
        <TitlePanel id="activity-heading" heading="Activity">
          <PanelFailure what="The activity" error={events.error} retry={() => void events.refetch()} />
          <Note>The timeline below is the title’s history on Cardano, read with the title.</Note>
        </TitlePanel>
        <TimelinePanel title={title} />
      </>
    );
  }
  return (
    <TitlePanel id="activity-heading" heading="Activity">
      {known === undefined ? (
        <PanelLoading what="the activity" />
      ) : known.length === 0 ? (
        <p className="text-muted">
          Nothing has happened to this title yet. Its issue appears here once it is confirmed.
        </p>
      ) : (
        <ActivityList events={known} linkToTitle={false} />
      )}
    </TitlePanel>
  );
}
