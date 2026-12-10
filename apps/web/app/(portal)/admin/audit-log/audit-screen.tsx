"use client";

import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingState,
  Notice,
  PrivacyLabel,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";

import { ExplorerLink } from "@/components/explorer-link";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { listAuditLog, type AuditEntry, type AuditFilter } from "@/lib/api/admin";
import { explainError } from "@/lib/api/problem";
import { config } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

/*
 * Who did what, and when (DESIGN §11.1, issue #57). Read-only: the platform's table is
 * append-only, and nothing on this page changes it.
 *
 * Some entries have fields the platform left out (an email address, a key). Only the names of
 * those fields reach the browser, never their values.
 */

const FIELDS = ["actor", "organisation", "action", "from", "to"] as const;
type FieldName = (typeof FIELDS)[number];
type Draft = Record<FieldName, string>;
const EMPTY: Draft = { actor: "", organisation: "", action: "", from: "", to: "" };

/** The filter the form holds, with the empty parts left out. */
export function filterOf(draft: Draft): AuditFilter {
  const filter: AuditFilter = {};
  for (const name of FIELDS) {
    const value = draft[name].trim();
    if (value) filter[name] = value;
  }
  return filter;
}

export const auditKey = (filter: AuditFilter) => ["admin", "audit-log", filter] as const;

export function AuditScreen() {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [applied, setApplied] = useState<AuditFilter>({});
  const filtered = Object.keys(applied).length > 0;

  // ISO days compare as text. An end before the start would match nothing, so it is not sent.
  const backwards = draft.from !== "" && draft.to !== "" && draft.to < draft.from;

  const log = useInfiniteQuery({
    queryKey: auditKey(applied),
    queryFn: ({ pageParam, signal }) => listAuditLog(applied, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const rows = log.data?.pages.flatMap((page) => page.items) ?? [];

  function apply(event: FormEvent) {
    event.preventDefault();
    if (!backwards) setApplied(filterOf(draft));
  }
  function clear() {
    setDraft(EMPTY);
    setApplied({});
  }
  const set = (name: FieldName) => (event: { target: { value: string } }) =>
    setDraft((current) => ({ ...current, [name]: event.target.value }));

  return (
    <PortalPage>
      <PageMasthead title="Audit log">
        <p>
          Sign-ins, key changes, transactions and refused actions, newest first. Nothing here can be edited.
        </p>
        <PrivacyLabel kind="off-chain" />
      </PageMasthead>

      <form onSubmit={apply} aria-label="Filter the audit log" className="panel grid gap-5 p-6" noValidate>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Field id="audit-actor" label="Actor" hint="Part of a person’s or a key’s name.">
            <Input
              id="audit-actor"
              value={draft.actor}
              onChange={set("actor")}
              maxLength={200}
              aria-describedby="audit-actor-hint"
            />
          </Field>
          <Field id="audit-organisation" label="Organisation">
            <Input
              id="audit-organisation"
              value={draft.organisation}
              onChange={set("organisation")}
              maxLength={200}
            />
          </Field>
          <Field id="audit-action" label="Action" hint="Such as title.issue or registry.">
            <Input
              id="audit-action"
              value={draft.action}
              onChange={set("action")}
              maxLength={80}
              aria-describedby="audit-action-hint"
            />
          </Field>
          <Field id="audit-from" label="From (UTC)">
            <Input id="audit-from" type="date" value={draft.from} onChange={set("from")} />
          </Field>
          <Field
            id="audit-to"
            label="To (UTC)"
            error={backwards ? "The last day is before the first day." : undefined}
          >
            <Input
              id="audit-to"
              type="date"
              value={draft.to}
              onChange={set("to")}
              aria-invalid={backwards || undefined}
              aria-describedby={backwards ? "audit-to-error" : undefined}
            />
          </Field>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={backwards}>
            Apply filter
          </Button>
          <Button type="button" variant="secondary" onClick={clear}>
            Clear
          </Button>
        </div>
      </form>

      {!log.data ? (
        log.isError ? (
          <LogError error={log.error} onRetry={() => void log.refetch()} />
        ) : (
          <LoadingState label="Loading the audit log" className="panel" />
        )
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState
            title="No entry matches this filter"
            action={
              <Button variant="secondary" onClick={clear}>
                Clear the filter
              </Button>
            }
          >
            <p>Widen the dates, or shorten the words you are searching for.</p>
          </EmptyState>
        ) : (
          <EmptyState title="The audit log is empty">
            <p>Every sign-in, key change and transaction is recorded here as it happens.</p>
          </EmptyState>
        )
      ) : (
        <>
          <p role="status" className="text-sm text-muted">
            {rows.length} {rows.length === 1 ? "entry" : "entries"} shown
            {filtered ? " for this filter" : ""}
            {log.hasNextPage ? "; there are more." : "; that is all of them."}
          </p>
          <Table aria-label="Audit log">
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Actor</Th>
                <Th>Action</Th>
                <Th>Target</Th>
                <Th>Transaction</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((entry) => (
                <Row key={entry.id} entry={entry} />
              ))}
            </tbody>
          </Table>
          {log.isError ? (
            <Notice tone="refused" role="alert">
              More entries could not be loaded. {explainError(log.error).message}
            </Notice>
          ) : null}
          {log.hasNextPage ? (
            <div>
              <Button
                variant="secondary"
                busy={log.isFetchingNextPage}
                onClick={() => void log.fetchNextPage()}
              >
                Load more
              </Button>
            </div>
          ) : null}
        </>
      )}
    </PortalPage>
  );
}

function Row({ entry }: { entry: AuditEntry }) {
  return (
    <tr className="align-top">
      <Td className="whitespace-nowrap">{formatDateTime(entry.at)}</Td>
      <Td>
        <span className="font-medium">{entry.actor.name}</span>
        {entry.actor.organisation ? (
          <span className="block text-sm text-muted">{entry.actor.organisation}</span>
        ) : null}
      </Td>
      <Td>{entry.action}</Td>
      <Td>
        {entry.target ?? <span className="text-muted">None</span>}
        {entry.redacted.length ? (
          <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge>Left out</Badge>
            <span className="text-sm text-muted">{entry.redacted.join(", ")}</span>
          </span>
        ) : null}
      </Td>
      <Td>
        {entry.txHash ? (
          <ExplorerLink href={config.cardanoTxUrl(entry.txHash)}>
            <span className="sr-only">Transaction of {entry.action}, </span>
            {entry.txHash.slice(0, 10)}…
          </ExplorerLink>
        ) : entry.transactionId ? (
          <span className="text-sm text-muted">Not on Cardano yet</span>
        ) : (
          <span className="text-muted">None</span>
        )}
      </Td>
    </tr>
  );
}

function LogError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The audit log could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry } : {})}
    />
  );
}
