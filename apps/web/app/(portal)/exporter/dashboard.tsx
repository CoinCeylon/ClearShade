"use client";

import { Button, Notice, PrivacyLabel, Skeleton, type PrivacyKind } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";

import { ExplorerLink } from "@/components/explorer-link";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TITLES_REFRESH_MS, useTitles } from "@/components/title-list";
import { TitleStatusBadges } from "@/components/title-status";
import {
  listChecks,
  listFinancingRequests,
  listOwnListings,
  listRecentEvents,
  type ActivityEvent,
} from "@/lib/api/exporter";
import { explainError } from "@/lib/api/problem";
import { config } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

import { CheckBadge, FinancingBadge, ListingBadge, MODE_LABEL } from "./exporter-labels";
import { FINANCING_REQUESTS_KEY } from "./titles/[id]/title-detail";

/*
 * The exporter's dashboard: titles, checks, financing requests and sales, then recent activity
 * (DESIGN §11.1). Each panel asks for its own list and has its own waiting, empty and failed
 * states, so one slow or failing list does not hide the others.
 */

/** How many rows a panel shows before it points to the full list. */
const PANEL_ROWS = 5;

const titleHref = (titleId: string) => `/exporter/titles/${titleId}`;
const linkClass = "rounded-sm font-medium text-ink underline underline-offset-4";

type PanelState =
  | { state: "loading" }
  | { state: "error"; error: unknown; retry: () => void }
  | { state: "empty" }
  | { state: "rows" };

function panelState(
  query: { isError: boolean; error: unknown; refetch: () => unknown },
  rows: unknown[] | undefined,
): PanelState {
  if (rows === undefined) {
    return query.isError
      ? { state: "error", error: query.error, retry: () => void query.refetch() }
      : { state: "loading" };
  }
  return rows.length === 0 ? { state: "empty" } : { state: "rows" };
}

function Panel({
  id,
  heading,
  privacy,
  status,
  noun,
  empty,
  footer,
  children,
}: {
  id: string;
  heading: string;
  privacy: PrivacyKind[];
  status: PanelState;
  /** What the panel lists, for its waiting and failed messages: "titles", "checks". */
  noun: string;
  empty: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className="panel grid grid-cols-[minmax(0,1fr)] content-start gap-4 p-6 sm:p-7"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id={id} className="type-title mr-auto text-xl">
          {heading}
        </h2>
        {privacy.map((kind) => (
          <PrivacyLabel key={kind} kind={kind} />
        ))}
      </div>

      {status.state === "loading" ? (
        <div role="status" className="grid gap-3">
          <span className="sr-only">Loading your {noun}</span>
          <Skeleton className="h-5 w-full" />
          <Skeleton className="h-5 w-4/5" />
          <Skeleton className="h-5 w-3/5" />
        </div>
      ) : status.state === "error" ? (
        <PanelError noun={noun} error={status.error} retry={status.retry} />
      ) : status.state === "empty" ? (
        <p className="text-muted">{empty}</p>
      ) : (
        children
      )}
      {status.state === "rows" && footer ? <div>{footer}</div> : null}
    </section>
  );
}

function PanelError({ noun, error, retry }: { noun: string; error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
      <p>
        <strong className="font-semibold">Your {noun} could not be loaded.</strong> {explained.message}
      </p>
      {explained.requestId ? (
        <p className="type-figures text-sm text-muted">Reference: {explained.requestId}</p>
      ) : null}
      {explained.retry === "safe" ? (
        <Button variant="secondary" size="sm" onClick={retry}>
          Try again<span className="sr-only">: {noun}</span>
        </Button>
      ) : null}
    </Notice>
  );
}

const rowClass = "flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line/70 py-3";

function BillLink({ titleId, blNumber }: { titleId: string; blNumber: string }) {
  return (
    <Link href={titleHref(titleId)} className={`${linkClass} type-figures`}>
      {/* The space sits outside the hidden word, so every screen reader keeps it. */}
      <span className="sr-only">Bill</span> {blNumber}
    </Link>
  );
}

export function ExporterDashboard() {
  return (
    <PortalPage>
      <PageMasthead title="Dashboard">
        <p>Your titles, document checks, financing requests and sales in one view.</p>
      </PageMasthead>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Titles />
        <Checks />
        <Financing />
        <Sales />
      </div>
      <Activity />
    </PortalPage>
  );
}

function Titles() {
  const titles = useTitles(undefined);
  const rows = titles.data?.pages[0]?.items;
  const more = (rows?.length ?? 0) > PANEL_ROWS || titles.hasNextPage;
  return (
    <Panel
      id="titles-heading"
      heading="Titles"
      privacy={["public-cardano"]}
      status={panelState(titles, rows)}
      noun="titles"
      empty="No titles yet: a title appears here when a carrier issues one to your organisation."
      footer={
        <Link href="/exporter/titles" className={linkClass}>
          {more ? "All titles" : "Open the title list"}
        </Link>
      }
    >
      <ul>
        {rows?.slice(0, PANEL_ROWS).map((title) => (
          <li key={title.id} className={rowClass}>
            <BillLink titleId={title.id} blNumber={title.blNumber} />
            <TitleStatusBadges title={title} />
            <span className="text-sm text-muted">
              {title.vessel.name}, voyage {title.voyage}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Checks() {
  const checks = useQuery({
    queryKey: ["exporter", "checks"],
    queryFn: ({ signal }) => listChecks(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  return (
    <Panel
      id="checks-heading"
      heading="Checks"
      privacy={["off-chain"]}
      status={panelState(checks, checks.data)}
      noun="checks"
      empty="No checks yet: upload documents on a title."
    >
      <ul>
        {checks.data?.slice(0, PANEL_ROWS).map((check) => (
          <li key={check.id} className={rowClass}>
            <BillLink titleId={check.titleId} blNumber={check.blNumber} />
            <CheckBadge check={check} />
            <time dateTime={check.createdAt} className="text-sm text-muted">
              {formatDateTime(check.createdAt)}
            </time>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function Financing() {
  const requests = useQuery({
    queryKey: FINANCING_REQUESTS_KEY,
    queryFn: ({ signal }) => listFinancingRequests(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  return (
    <Panel
      id="financing-heading"
      heading="Financing requests"
      privacy={["off-chain"]}
      status={panelState(requests, requests.data)}
      noun="financing requests"
      empty="No financing requests yet: ask a member bank from a title."
    >
      <ul>
        {requests.data?.slice(0, PANEL_ROWS).map((request) => (
          <li key={request.id} className={rowClass}>
            <BillLink titleId={request.titleId} blNumber={request.blNumber} />
            <span>{request.bank.name}</span>
            <FinancingBadge status={request.status} />
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted">
        Only you, the bank you asked and the platform know which bank it was. Amounts and terms stay with the
        bank.
      </p>
    </Panel>
  );
}

function Sales() {
  const listings = useQuery({
    queryKey: ["exporter", "listings"],
    queryFn: ({ signal }) => listOwnListings(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  return (
    <Panel
      id="sales-heading"
      heading="Sales"
      privacy={["public-cardano", "off-chain"]}
      status={panelState(listings, listings.data)}
      noun="sales"
      empty="No sales yet: list a title to offer it to a buyer."
    >
      <ul>
        {listings.data?.slice(0, PANEL_ROWS).map((listing) => (
          <li key={listing.id} className={rowClass}>
            <BillLink titleId={listing.titleId} blNumber={listing.blNumber} />
            <ListingBadge status={listing.status} />
            <span className="basis-full text-sm text-muted">
              {MODE_LABEL[listing.mode]}
              {listing.buyer ? `. Buyer: ${listing.buyer.name}` : ""}
              {listing.status === "open" && listing.expiresAt
                ? `. Open until ${formatDateTime(listing.expiresAt)}`
                : ""}
              {/* A listing waiting for the lender is a draft; nothing of it is on Cardano yet. */}
              {listing.status === "awaiting_lender" ? ". A draft, off-chain." : ". On Cardano."}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

/** What happened, in a sentence. An event type that is not here is left out of the list. */
const SENTENCE: Record<string, (bill: string) => string> = {
  "title.issued": (bill) => `Title issued for ${bill}`,
  "title.transferred": (bill) => `Title for ${bill} transferred to a new holder`,
  "title.pledged": (bill) => `Title for ${bill} pledged to a lender`,
  "title.pledge_released": (bill) => `Pledge released on the title for ${bill}`,
  "title.enforced": (bill) => `The lender enforced the pledge on the title for ${bill}`,
  "title.listed": (bill) => `Title for ${bill} listed for sale`,
  "title.listing_cancelled": (bill) => `Listing cancelled for ${bill}`,
  "title.sold": (bill) => `Title for ${bill} sold`,
  "title.surrender_requested": (bill) => `Surrender requested for ${bill}`,
  "title.surrendered": (bill) => `Title for ${bill} surrendered to the carrier`,
  "check.completed": (bill) => `Document check completed for ${bill}`,
  "financing_request.sent": (bill) => `Financing request sent for ${bill}`,
  "financing_request.approved": (bill) => `Financing request approved for ${bill}`,
  "financing_request.declined": (bill) => `Financing request declined for ${bill}`,
};

function sentenceFor(event: ActivityEvent): string | undefined {
  return SENTENCE[event.type]?.(event.blNumber ? `bill ${event.blNumber}` : "a title");
}

function Activity() {
  const events = useQuery({
    queryKey: ["exporter", "events"],
    queryFn: ({ signal }) => listRecentEvents(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });
  const known = events.data?.flatMap((event) => {
    const sentence = sentenceFor(event);
    return sentence ? [{ event, sentence }] : [];
  });

  return (
    <Panel
      id="activity-heading"
      heading="Recent activity"
      privacy={["public-cardano", "off-chain"]}
      status={panelState(events, known)}
      noun="recent activity"
      empty="Nothing has happened yet. Issues, checks, pledges and sales appear here."
    >
      <ol>
        {known?.map(({ event, sentence }) => (
          <li
            key={event.id}
            className="grid gap-x-6 gap-y-1 border-t border-line/70 py-3 sm:grid-cols-[13rem_minmax(0,1fr)_auto]"
          >
            <time dateTime={event.at} className="text-muted">
              {formatDateTime(event.at)}
            </time>
            <p>
              {event.titleId ? (
                <Link href={titleHref(event.titleId)} className={linkClass}>
                  {sentence}
                </Link>
              ) : (
                sentence
              )}
            </p>
            {event.txHash ? (
              <ExplorerLink href={config.cardanoTxUrl(event.txHash)}>
                On Cardano<span className="sr-only">: view the transaction for “{sentence}”</span>
              </ExplorerLink>
            ) : (
              <span className="text-sm text-muted">Off-chain</span>
            )}
          </li>
        ))}
      </ol>
    </Panel>
  );
}
