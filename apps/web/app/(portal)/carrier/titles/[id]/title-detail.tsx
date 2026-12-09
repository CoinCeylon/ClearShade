"use client";

import { buttonClass, EmptyState, ErrorState, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { CopyButton } from "@/components/copy-button";
import { ExplorerLink } from "@/components/explorer-link";
import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TitleStatusBadges } from "@/components/title-status";
import { TransactionStatus } from "@/components/transaction-status";
import { ApiError, explainError } from "@/lib/api/problem";
import { getTitle, type TitleDetail as Title, type TitleEventKind } from "@/lib/api/titles";
import { config } from "@/lib/config";
import { formatDate, formatDateTime } from "@/lib/format";

import { TITLES_REFRESH_MS } from "../title-list";

const TITLE_ID = /^[0-9a-f]{64}$/;

export function useTitle(id: string) {
  const wellFormed = TITLE_ID.test(id);
  return useQuery({
    queryKey: ["titles", "detail", id],
    queryFn: ({ signal }) => getTitle(id, signal),
    enabled: wellFormed,
    refetchInterval: TITLES_REFRESH_MS,
  });
}

/** Whether the API said this title does not exist, or is not this organisation's to see. */
export const isMissing = (id: string, error: unknown) =>
  !TITLE_ID.test(id) || (error instanceof ApiError && error.status === 404);

export function NoSuchTitle() {
  return (
    <EmptyState
      title="No such title"
      action={
        <Link href="/carrier/titles" className={buttonClass("secondary", "md")}>
          Back to titles
        </Link>
      }
    >
      <p>
        There is no title with this ID among the ones your line has issued. Check the address, or find the
        title in the list.
      </p>
    </EmptyState>
  );
}

const EVENT_LABEL: Record<TitleEventKind, string> = {
  issued: "Issued",
  transferred: "Transferred",
  pledged: "Pledged",
  pledge_released: "Pledge released",
  enforced: "Enforced",
  listed: "Listed",
  listing_cancelled: "Listing cancelled",
  sold: "Sold",
  surrender_requested: "Surrender requested",
  surrendered: "Surrendered",
};

export function TitleDetail({ id }: { id: string }) {
  const title = useTitle(id);

  if (isMissing(id, title.error)) {
    return (
      <PortalPage>
        <PageMasthead title="Title" />
        <NoSuchTitle />
      </PortalPage>
    );
  }
  if (title.isError && !title.data) {
    const { message, requestId, retry } = explainError(title.error);
    return (
      <PortalPage>
        <PageMasthead title="Title" />
        <ErrorState
          title="This title could not be loaded"
          message={message}
          requestId={requestId}
          onRetry={retry === "safe" ? () => void title.refetch() : undefined}
        />
      </PortalPage>
    );
  }
  if (!title.data) {
    return (
      <PortalPage>
        <PageMasthead title="Title" />
        <div role="status" className="panel grid gap-4 p-6 sm:p-8">
          <span className="sr-only">Loading the title</span>
          <Skeleton className="h-7 w-1/2" />
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-4/5" />
          <Skeleton className="h-5 w-2/3" />
        </div>
      </PortalPage>
    );
  }

  const data = title.data;
  return (
    <PortalPage>
      <PageMasthead title={`Bill ${data.blNumber}`}>
        <TitleStatusBadges title={data} />
        <p>
          {data.vessel.name}, voyage {data.voyage}. Held by {data.holder.name}.
        </p>
      </PageMasthead>

      {data.pendingTransactionId ? (
        <section aria-labelledby="progress-heading" className="panel grid gap-4 p-6 sm:p-8">
          <h2 id="progress-heading" className="type-title text-xl">
            Transaction in progress
          </h2>
          <TransactionStatus
            transactionId={data.pendingTransactionId}
            label={data.status === "issuing" ? "Issue title" : "Surrender"}
          />
        </section>
      ) : null}

      <OnChain title={data} />
      <BillOfLading title={data} />
      <Timeline title={data} />
    </PortalPage>
  );
}

function OnChain({ title }: { title: Title }) {
  return (
    <section
      aria-labelledby="on-chain-heading"
      className="panel grid grid-cols-[minmax(0,1fr)] gap-4 p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="on-chain-heading" className="type-title text-xl">
          On Cardano
        </h2>
        <PrivacyLabel kind="public-cardano" />
      </div>

      <dl>
        <Fact term="Title ID">
          <Hex>{title.id}</Hex>
          <CopyButton value={title.id} label="Copy the title ID" copied="Title ID copied" />
        </Fact>
        <Fact term="Status">
          <TitleStatusBadges title={title} />
          {title.status === "issuing" ? <Note>The issue transaction is not confirmed yet.</Note> : null}
        </Fact>
        <Fact term="Holder">
          <p>{title.holder.name}</p>
          <Note>Cardano shows the holder as a key, not by name. The name is known to the platform only.</Note>
        </Fact>
        <Fact term="Pledge">
          {title.pledged ? (
            <>
              <p>Pledged</p>
              <Note>
                The title is locked for a lender and cannot be transferred. The lender is a one-time key on
                Cardano and is not named; a carrier is not told who it is.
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
        <Link href={`/carrier/titles/${title.id}/print`} className={buttonClass("secondary", "md")}>
          Print QR code
        </Link>
      </div>
      <Note>
        The platform last read this title from Cardano at{" "}
        <time dateTime={title.indexedAt}>{formatDateTime(title.indexedAt)}</time>. &ldquo;Check on
        Cardano&rdquo; reads the chain again without the platform.
      </Note>
    </section>
  );
}

function PartyLines({ party }: { party: { name: string; address?: string | undefined } }) {
  return (
    <>
      <p>{party.name}</p>
      {party.address ? <Note>{party.address}</Note> : null}
    </>
  );
}

function BillOfLading({ title }: { title: Title }) {
  const { bl } = title;
  return (
    <section aria-labelledby="bl-heading" className="panel grid grid-cols-[minmax(0,1fr)] gap-4 p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="bl-heading" className="type-title text-xl">
          Bill of lading
        </h2>
        <PrivacyLabel kind="off-chain" />
      </div>
      <dl>
        <Fact term="Bill number">
          <p className="type-figures">{title.blNumber}</p>
          <Note>Cardano holds only a salted hash of this number.</Note>
        </Fact>
        <Fact term="Vessel and voyage">
          <p>
            {title.vessel.name}, voyage {title.voyage}
          </p>
        </Fact>
        <Fact term="Route">
          <p className="type-figures">
            {bl.portOfLoading} to {bl.portOfDischarge}
          </p>
          <Note>Shipped on board {formatDate(bl.shippedOnBoardDate)}.</Note>
        </Fact>
        <Fact term="Shipper">
          <PartyLines party={bl.shipper} />
        </Fact>
        <Fact term="Consignee">
          <PartyLines party={bl.consignee} />
        </Fact>
        {bl.notifyParty ? (
          <Fact term="Notify party">
            <PartyLines party={bl.notifyParty} />
          </Fact>
        ) : null}
        <Fact term={bl.containers.length === 1 ? "Container" : "Containers"}>
          <ul className="type-figures grid gap-0.5">
            {bl.containers.map((container) => (
              <li key={container}>{container}</li>
            ))}
          </ul>
        </Fact>
        {title.documentSha256 ? (
          <Fact term="PDF (SHA-256)">
            <Hex>{title.documentSha256}</Hex>
            <Note>Cardano holds only a salted hash of this value.</Note>
          </Fact>
        ) : null}
      </dl>
    </section>
  );
}

function Timeline({ title }: { title: Title }) {
  return (
    <section
      aria-labelledby="timeline-heading"
      className="panel grid grid-cols-[minmax(0,1fr)] gap-4 p-6 sm:p-8"
    >
      <h2 id="timeline-heading" className="type-title text-xl">
        Timeline
      </h2>
      {title.history.length === 0 ? (
        <p className="text-muted">
          Nothing has happened to this title yet. Its issue appears here once it is confirmed.
        </p>
      ) : (
        <ol className="grid">
          {title.history.map((event, index) => (
            <li
              key={`${event.kind}-${event.at}-${index}`}
              className="grid gap-x-6 gap-y-1 border-t border-line/70 py-3.5 sm:grid-cols-[14rem_minmax(0,1fr)_auto]"
            >
              <p className="font-medium text-ink">{EVENT_LABEL[event.kind]}</p>
              <p className="text-muted">
                <time dateTime={event.at}>{formatDateTime(event.at)}</time>
              </p>
              {event.txHash ? (
                <ExplorerLink href={config.cardanoTxUrl(event.txHash)}>
                  View transaction
                  <span className="sr-only">
                    : {EVENT_LABEL[event.kind]}, {formatDateTime(event.at)}
                  </span>
                </ExplorerLink>
              ) : (
                <span className="text-sm text-muted">Not a transaction</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
