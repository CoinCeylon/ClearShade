"use client";

import { Button, Notice, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";

import { PageMasthead } from "@/components/page-masthead";
import { TitleFrame, TitlePanel } from "@/components/title-panels";
import { CHECK_POLL_MS, FINAL_CHECK_STATUSES, listChecks } from "@/lib/api/checks";
import { explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { formatDateTime } from "@/lib/format";

import { CheckBadge } from "../../exporter-labels";

/* Pieces shared by the screens under one of the exporter's titles. */

export const titleHref = (titleId: string) => `/exporter/titles/${titleId}`;
export const linkClass = "rounded-sm font-medium text-ink underline underline-offset-4";

const NO_SUCH_TITLE =
  "There is no title with this ID among the ones your organisation holds or has held. Check the address, or find the title in the list.";

/**
 * A screen about one title: loads the title, then draws a masthead that names the bill and leads
 * back to the title's own page.
 */
export function TitleScreen({
  id,
  heading,
  intro,
  children,
}: {
  id: string;
  /** What this screen is, before the bill number: "Documents", "Request financing". */
  heading: string;
  intro: ReactNode;
  children: (title: TitleDetail) => ReactNode;
}) {
  return (
    <TitleFrame id={id} backHref="/exporter/titles" missing={NO_SUCH_TITLE}>
      {(title) => (
        <>
          <PageMasthead title={heading}>
            <p>
              <Link href={titleHref(title.id)} className={linkClass}>
                {/* The space sits outside the hidden words, so every screen reader keeps it. */}
                <span className="sr-only">Back to</span> Bill{" "}
                <span className="type-figures">{title.blNumber}</span>
              </Link>
              <span className="text-muted">
                {" "}
                · {title.vessel.name}, voyage {title.voyage}
              </span>
            </p>
            {intro}
          </PageMasthead>
          {children(title)}
        </>
      )}
    </TitleFrame>
  );
}

/** The off-chain label with the sentence that says who can read what is under it. */
export function OffChainNote({ children }: { children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <PrivacyLabel kind="off-chain" />
      <span>{children}</span>
    </p>
  );
}

/** A failed list inside a panel: what failed, and a way to ask again. */
export function PanelFailure({ what, error, retry }: { what: string; error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <Notice tone="refused" role="alert" className="grid justify-items-start gap-2">
      <p>
        <strong className="font-semibold">{what} could not be loaded.</strong> {explained.message}
      </p>
      {explained.requestId ? (
        <p className="type-figures text-sm text-muted">Reference: {explained.requestId}</p>
      ) : null}
      {explained.retry === "safe" ? (
        <Button variant="secondary" size="sm" onClick={retry}>
          Try again<span className="sr-only">: {what.toLowerCase()}</span>
        </Button>
      ) : null}
    </Notice>
  );
}

export function PanelLoading({ what }: { what: string }) {
  return (
    <div role="status" className="grid gap-3">
      <span className="sr-only">Loading {what}</span>
      <Skeleton className="h-5 w-3/4" />
      <Skeleton className="h-5 w-1/2" />
    </div>
  );
}

export const checksKey = (titleId: string) => ["exporter", "checks", titleId] as const;

/** Every check of one title, newest first. Read again while one of them is still running. */
export function useTitleChecks(titleId: string) {
  return useQuery({
    queryKey: checksKey(titleId),
    queryFn: ({ signal }) => listChecks(titleId, signal),
    refetchInterval: (query) =>
      query.state.data?.some((check) => !FINAL_CHECK_STATUSES.includes(check.status)) ? CHECK_POLL_MS : false,
  });
}

/** Every check of one title, newest first: each leads to its report. */
export function CheckHistory({ titleId, currentId }: { titleId: string; currentId?: string }) {
  const checks = useTitleChecks(titleId);

  return (
    <TitlePanel id="check-history-heading" heading="Check history" privacy="off-chain">
      {checks.data === undefined ? (
        checks.isError ? (
          <PanelFailure what="The check history" error={checks.error} retry={() => void checks.refetch()} />
        ) : (
          <PanelLoading what="the check history" />
        )
      ) : checks.data.length === 0 ? (
        <p className="text-muted">No check has been run on this title’s documents yet.</p>
      ) : (
        <ol>
          {checks.data.map((check) => (
            <li
              key={check.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line/70 py-3"
            >
              <time dateTime={check.createdAt} className="type-figures">
                {formatDateTime(check.createdAt)}
              </time>
              <CheckBadge check={check} />
              {check.id === currentId ? (
                <span className="text-sm text-muted" aria-current="true">
                  Shown on this page
                </span>
              ) : (
                <Link href={`${titleHref(titleId)}/checks/${check.id}`} className={linkClass}>
                  Open the report <span className="sr-only">of {formatDateTime(check.createdAt)}</span>
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
    </TitlePanel>
  );
}
