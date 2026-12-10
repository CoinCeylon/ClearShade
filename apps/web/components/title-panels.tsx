"use client";

import { buttonClass, EmptyState, ErrorState, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";

import { ExplorerLink } from "@/components/explorer-link";
import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TITLES_REFRESH_MS } from "@/components/title-list";
import { ApiError, explainError } from "@/lib/api/problem";
import { getTitle, type TitleDetail, type TitleEventKind } from "@/lib/api/titles";
import { config } from "@/lib/config";
import { formatDate, formatDateTime } from "@/lib/format";

/* The parts of a title's page that the carrier's and the holder's portals share. */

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

export function NoSuchTitle({ backHref, children }: { backHref: string; children: ReactNode }) {
  return (
    <EmptyState
      title="No such title"
      action={
        <Link href={backHref} className={buttonClass("secondary", "md")}>
          Back to titles
        </Link>
      }
    >
      <p>{children}</p>
    </EmptyState>
  );
}

/**
 * Loads one title and covers the three ways there may be nothing to show: no such title, a
 * failure, and the wait. `children` draws the page once the title is in.
 */
export function TitleFrame({
  id,
  backHref,
  missing,
  children,
}: {
  id: string;
  backHref: string;
  /** What to say when there is no such title among the ones this organisation may see. */
  missing: string;
  children: (title: TitleDetail) => ReactNode;
}) {
  const title = useTitle(id);

  if (isMissing(id, title.error)) {
    return (
      <PortalPage>
        <PageMasthead title="Title" />
        <NoSuchTitle backHref={backHref}>{missing}</NoSuchTitle>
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
  return <PortalPage>{children(title.data)}</PortalPage>;
}

/** A card on a title's page: a heading, the privacy label for what is in it, and the content. */
export function TitlePanel({
  id,
  heading,
  privacy,
  children,
}: {
  /** Names the heading for `aria-labelledby`; unique on the page. */
  id: string;
  heading: string;
  privacy?: "public-cardano" | "off-chain";
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="panel grid grid-cols-[minmax(0,1fr)] gap-4 p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* Focusable from code only, so a page can move the focus to a panel that has just appeared. */}
        <h2 id={id} tabIndex={-1} className="type-title rounded-sm text-xl">
          {heading}
        </h2>
        {privacy ? <PrivacyLabel kind={privacy} /> : null}
      </div>
      {children}
    </section>
  );
}

/** When the platform last read the title, and where to read the chain without the platform. */
export function IndexedNote({ title }: { title: TitleDetail }) {
  return (
    <Note>
      The platform last read this title from Cardano at{" "}
      <time dateTime={title.indexedAt}>{formatDateTime(title.indexedAt)}</time>. &ldquo;Check on
      Cardano&rdquo; reads the chain again without the platform.
    </Note>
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

export function BillOfLadingPanel({ title }: { title: TitleDetail }) {
  const { bl } = title;
  return (
    <TitlePanel id="bl-heading" heading="Bill of lading" privacy="off-chain">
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
    </TitlePanel>
  );
}

export const EVENT_LABEL: Record<TitleEventKind, string> = {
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

export function TimelinePanel({ title }: { title: TitleDetail }) {
  return (
    <TitlePanel id="timeline-heading" heading="Timeline">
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
    </TitlePanel>
  );
}
