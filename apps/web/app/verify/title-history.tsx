"use client";

import { Button, Notice, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { config } from "@/lib/config";
import {
  EVENT_LABEL,
  HISTORY_PAGE,
  readEvents,
  readHistoryIndex,
  type TitleEvent,
} from "@/lib/chain/history";

import {
  chainFailureMessage,
  ExplorerLink,
  Hex,
  Note,
  RefreshButton,
  retryChainRead,
  when,
} from "./chain-parts";

const QUERY = { staleTime: 20_000, refetchOnWindowFocus: false, retry: retryChainRead } as const;

/**
 * A title's history from Cardano: first which transactions touched its token, then what each of
 * them did, a page at a time. Nothing is asked until `enabled` is true.
 */
export function useTitleHistory(titleId: string, enabled: boolean) {
  const index = useQuery({
    queryKey: ["chain", "history", titleId],
    queryFn: ({ signal }) => readHistoryIndex(titleId, signal),
    enabled,
    ...QUERY,
  });
  const txs = index.data?.state === "ok" ? index.data.txs : undefined;
  const count = txs?.length ?? 0;

  const pages = useInfiniteQuery({
    // A history only grows at its newest end, so its length and newest transaction name it.
    queryKey: ["chain", "events", titleId, count, txs?.[0]?.txHash ?? ""],
    queryFn: ({ pageParam, signal }) =>
      readEvents(
        titleId,
        (txs ?? []).slice(pageParam * HISTORY_PAGE, (pageParam + 1) * HISTORY_PAGE),
        signal,
      ),
    initialPageParam: 0,
    getNextPageParam: (_last, all) => (all.length * HISTORY_PAGE < count ? all.length : undefined),
    enabled: enabled && count > 0,
    ...QUERY,
  });

  const events = pages.data?.pages.flat() ?? [];
  return {
    index,
    pages,
    /** How many transactions the history has; undefined until that is known. */
    count: txs ? count : undefined,
    events,
    /** The newest event, once the first page is read. */
    latest: events[0],
    /** True until there is something to show: the list, the fact that it is empty, or an error. */
    pending: enabled && (index.isPending || (count > 0 && pages.isPending)),
    error: index.error ?? pages.error,
    refresh: () => {
      void index.refetch();
      if (count > 0) void pages.refetch();
    },
  };
}

/** True once the element has come near the visible part of the page. */
function useSeen<T extends Element>(skip: boolean) {
  const ref = useRef<T>(null);
  // Where the browser cannot say what is visible, nothing waits for it.
  const [seen, setSeen] = useState(() => skip || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const node = ref.current;
    if (seen || !node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [seen]);
  return { ref, seen };
}

/**
 * Every transaction that issued, moved or retired the title, newest first, each with a link to
 * the block explorer. The chain is asked only when this section comes into view, unless `eager`.
 */
export function TitleHistory({ titleId, eager = false }: { titleId: string; eager?: boolean }) {
  const { ref, seen } = useSeen<HTMLElement>(eager);
  const history = useTitleHistory(titleId, seen);
  const { index, pages, count, events } = history;

  return (
    <section
      ref={ref}
      aria-labelledby="history-heading"
      className="panel grid grid-cols-[minmax(0,1fr)] gap-5 p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="history-heading" className="type-title text-2xl">
          History
        </h2>
        <PrivacyLabel kind="public-cardano" />
        {count !== undefined ? (
          <div className="ml-auto">
            <RefreshButton busy={index.isFetching || pages.isFetching} onRefresh={history.refresh} />
          </div>
        ) : null}
      </div>
      <p className="max-w-[64ch] text-muted">
        Every Cardano transaction that issued, moved or retired this title, newest first. Each event is worked
        out from what the title&rsquo;s datum was before the transaction and what it is after.
      </p>

      {!seen || history.pending ? (
        <div role="status" className="grid gap-3">
          <span className="sr-only">Reading the history from Cardano</span>
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
          <Skeleton className="h-14" />
        </div>
      ) : events.length === 0 && history.error ? (
        <Unavailable error={history.error} onRetry={history.refresh} />
      ) : index.data?.state === "not-deployed" ? (
        <Notice>Titles are not live on Preprod yet, so there is no history to read.</Notice>
      ) : count === 0 ? (
        <Notice>
          No transaction for this title was found yet. A new title can take a minute to appear here.
        </Notice>
      ) : (
        <>
          <ol className="grid">
            {events.map((event) => (
              <EventRow key={event.txHash} event={event} />
            ))}
          </ol>
          {pages.isFetchNextPageError ? (
            <Unavailable error={pages.error} onRetry={() => void pages.fetchNextPage()} />
          ) : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line/70 pt-4">
            <p className="text-sm text-muted">
              Showing <span className="type-figures">{events.length}</span> of{" "}
              <span className="type-figures">{count}</span> {count === 1 ? "transaction" : "transactions"}.
            </p>
            {pages.hasNextPage ? (
              <Button
                variant="secondary"
                size="sm"
                busy={pages.isFetchingNextPage}
                onClick={() => void pages.fetchNextPage()}
              >
                Show earlier transactions
              </Button>
            ) : null}
          </div>
        </>
      )}
    </section>
  );
}

/** The history could not be read. Nothing is shown from the platform instead. */
function Unavailable({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
      <p>
        <strong className="font-semibold">History unavailable.</strong> {chainFailureMessage(error)}
      </p>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </Notice>
  );
}

function EventRow({ event }: { event: TitleEvent }) {
  const label = EVENT_LABEL[event.kind];
  const time = when(event.time);
  return (
    <li className="grid gap-x-6 gap-y-2 border-t border-line/70 py-4 sm:grid-cols-[13rem_minmax(0,1fr)_auto]">
      <div className="grid content-start gap-0.5">
        <span className="font-medium text-ink">{label}</span>
        <time dateTime={new Date(event.time).toISOString()} className="type-figures text-sm text-muted">
          {time}
        </time>
      </div>
      <div className="grid min-w-0 content-start justify-items-start gap-1">
        {event.holderAfter ? (
          <>
            <span className="text-sm text-muted">Holder after</span>
            <Hex>{event.holderAfter}</Hex>
          </>
        ) : event.kind === "surrendered" ? (
          <Note>The title&rsquo;s token was burned. No one holds it.</Note>
        ) : (
          <Note>The holder could not be read from this transaction.</Note>
        )}
        {event.kind === "unrecognised" ? (
          <Note>
            This transaction changed the title in a way this page does not recognise. Check it on the block
            explorer.
          </Note>
        ) : null}
      </div>
      <p className="text-sm">
        <ExplorerLink href={config.cardanoTxUrl(event.txHash)}>
          View transaction
          <span className="sr-only">
            : {label}, {time}
          </span>
        </ExplorerLink>
      </p>
    </li>
  );
}
