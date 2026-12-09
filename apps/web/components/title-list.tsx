"use client";

import {
  Button,
  buttonClass,
  cn,
  EmptyState,
  ErrorState,
  PrivacyLabel,
  Skeleton,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { useInfiniteQuery } from "@tanstack/react-query";
import Link from "next/link";

import { CopyButton } from "@/components/copy-button";
import { ExplorerLink } from "@/components/explorer-link";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { STATUS_LABEL, TitleStatusBadges } from "@/components/title-status";
import { explainError } from "@/lib/api/problem";
import { listTitles, TITLE_FILTERS, type TitleFilter, type TitleSummary } from "@/lib/api/titles";
import { config } from "@/lib/config";
import { formatDateTime, shortId } from "@/lib/format";

/** The platform's indexer reads the chain every 20 seconds, so the list asks again as often. */
export const TITLES_REFRESH_MS = 20_000;

const TABS: { status: TitleFilter | undefined; label: string }[] = [
  { status: undefined, label: "All" },
  ...TITLE_FILTERS.map((status) => ({ status, label: STATUS_LABEL[status] })),
];

/** The words and addresses that differ between the carrier's list and a holder's list. */
type ListView = {
  /** Where the list lives; a title's page is `<base>/<title ID>`. */
  base: string;
  intro: string;
  action?: { href: string; label: string };
  emptyAll: string;
  emptyFiltered: string;
};

const VIEWS = {
  carrier: {
    base: "/carrier/titles",
    intro: "Every bill of lading your line has issued as a title, with its current state on Cardano.",
    action: { href: "/carrier/titles/new", label: "Issue a title" },
    emptyAll: "No titles yet. Issue one here, or send one through the API with your API key.",
    emptyFiltered: "Titles in this state appear here. Choose All to see every title your line has issued.",
  },
  exporter: {
    base: "/exporter/titles",
    intro: "The titles your organisation holds, and whether each one is free, pledged or listed for sale.",
    emptyAll: "No titles yet. A title appears here when a carrier issues one to your organisation.",
    emptyFiltered: "Titles in this state appear here. Choose All to see every title you hold.",
  },
} satisfies Record<string, ListView>;

export type TitleListPortal = keyof typeof VIEWS;

export function useTitles(status: TitleFilter | undefined) {
  return useInfiniteQuery({
    queryKey: ["titles", "list", status ?? "all"],
    queryFn: ({ pageParam, signal }) => listTitles({ status, cursor: pageParam }, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    refetchInterval: TITLES_REFRESH_MS,
  });
}

export function TitleList({
  status,
  portal = "carrier",
}: {
  status: TitleFilter | undefined;
  portal?: TitleListPortal;
}) {
  const view: ListView = VIEWS[portal];
  const titles = useTitles(status);
  const rows = titles.data?.pages.flatMap((page) => page.items) ?? [];
  const hrefFor = (filter: TitleFilter | undefined) => (filter ? `${view.base}?status=${filter}` : view.base);

  return (
    <PortalPage>
      <PageMasthead title="Titles">
        <p>{view.intro}</p>
        {view.action ? (
          <Link href={view.action.href} className={buttonClass("primary", "md")}>
            {view.action.label}
          </Link>
        ) : null}
      </PageMasthead>

      <nav aria-label="Filter by status">
        <ul className="flex flex-wrap gap-1.5">
          {TABS.map((tab) => {
            const active = tab.status === status;
            return (
              <li key={tab.label}>
                <Link
                  href={hrefFor(tab.status)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "flex min-h-9 items-center rounded-full border px-4 text-[0.9375rem] font-medium transition-colors",
                    active
                      ? "border-ink bg-ink text-canvas"
                      : "border-line bg-surface text-muted hover:border-muted/70 hover:text-ink",
                  )}
                >
                  {tab.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      <ul className="grid gap-x-6 gap-y-2 text-sm text-muted sm:grid-cols-2">
        <li className="flex flex-wrap items-center gap-2">
          <PrivacyLabel kind="public-cardano" />
          Status, and the holder as a key without a name.
        </li>
        <li className="flex flex-wrap items-center gap-2">
          <PrivacyLabel kind="off-chain" />
          Bill number, vessel, voyage and the holder&rsquo;s name.
        </li>
      </ul>

      {titles.isPending ? (
        <LoadingRows />
      ) : titles.isError && !rows.length ? (
        <ListError error={titles.error} onRetry={() => void titles.refetch()} />
      ) : rows.length === 0 ? (
        <NoTitles status={status} view={view} />
      ) : (
        <>
          <TitleTable rows={rows} base={view.base} />
          <div className="flex flex-wrap items-center gap-4">
            {titles.hasNextPage ? (
              <Button
                variant="secondary"
                busy={titles.isFetchingNextPage}
                onClick={() => void titles.fetchNextPage()}
              >
                Load more
              </Button>
            ) : null}
            <p role="status" className="text-sm text-muted">
              Showing {rows.length} {rows.length === 1 ? "title" : "titles"}
              {titles.hasNextPage ? ". There are more." : "."}
              {titles.isError ? " The list could not be refreshed just now." : ""}
            </p>
          </div>
        </>
      )}
    </PortalPage>
  );
}

function TitleTable({ rows, base }: { rows: TitleSummary[]; base: string }) {
  return (
    <Table aria-label="Titles">
      <thead>
        <tr>
          <Th>Title ID</Th>
          <Th>Bill number</Th>
          <Th>Vessel and voyage</Th>
          <Th>Holder</Th>
          <Th>Status</Th>
          <Th>Issued</Th>
          <Th>
            <span className="sr-only">On Cardano</span>
          </Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((title) => (
          <tr key={title.id} className="align-top">
            <Td>
              <span className="flex items-center gap-2 whitespace-nowrap">
                <Link
                  href={`${base}/${title.id}`}
                  className="rounded-sm font-medium text-ink underline underline-offset-4"
                  aria-label={`Title ${shortId(title.id)}, bill ${title.blNumber}`}
                >
                  {shortId(title.id)}
                </Link>
                <CopyButton
                  value={title.id}
                  label={`Copy the title ID of bill ${title.blNumber}`}
                  copied="Title ID copied"
                />
              </span>
            </Td>
            <Td className="whitespace-nowrap">{title.blNumber}</Td>
            <Td>
              {title.vessel.name}
              <span className="block text-sm text-muted">Voyage {title.voyage}</span>
            </Td>
            <Td>{title.holder.name}</Td>
            <Td>
              <TitleStatusBadges title={title} />
            </Td>
            <Td className="whitespace-nowrap">{formatDateTime(title.issuedAt)}</Td>
            <Td className="whitespace-nowrap">
              {title.issueTxHash ? (
                <ExplorerLink href={config.cardanoTxUrl(title.issueTxHash)}>
                  Explorer<span className="sr-only">: issue transaction of bill {title.blNumber}</span>
                </ExplorerLink>
              ) : null}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function LoadingRows() {
  return (
    <div role="status" className="panel grid gap-4 p-5">
      <span className="sr-only">Loading your titles</span>
      {Array.from({ length: 5 }, (_, row) => (
        <Skeleton key={row} className="h-6 w-full" />
      ))}
    </div>
  );
}

function ListError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { message, requestId, retry } = explainError(error);
  return (
    <ErrorState
      title="Your titles could not be loaded"
      message={message}
      requestId={requestId}
      onRetry={retry === "safe" ? onRetry : undefined}
    />
  );
}

function NoTitles({ status, view }: { status: TitleFilter | undefined; view: ListView }) {
  if (status) {
    return (
      <EmptyState title={`No titles with the status “${STATUS_LABEL[status]}”`}>
        <p>{view.emptyFiltered}</p>
      </EmptyState>
    );
  }
  return (
    <EmptyState
      title="No titles yet"
      action={
        view.action ? (
          <Link href={view.action.href} className={buttonClass("primary", "md")}>
            {view.action.label}
          </Link>
        ) : undefined
      }
    >
      <p>{view.emptyAll}</p>
    </EmptyState>
  );
}
