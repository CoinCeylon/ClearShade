"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  Notice,
  PrivacyLabel,
  Skeleton,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { useMutation } from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";

import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TransactionStatus } from "@/components/transaction-status";
import { useTitles } from "@/components/title-list";
import { explainError } from "@/lib/api/problem";
import { approveSurrender, type TitleSummary } from "@/lib/api/titles";
import { formatDateTime, shortId } from "@/lib/format";

export const NOT_FREE = "Only an active, unpledged title can be surrendered";

type Approved = { titleId: string; blNumber: string; transactionId: string };

export function SurrenderQueue() {
  const requests = useTitles("surrender_requested");
  const rows = requests.data?.pages.flatMap((page) => page.items) ?? [];

  // What was approved on this visit stays on the page after its title leaves the queue.
  const [approved, setApproved] = useState<Approved[]>([]);
  const waiting = rows.filter((title) => !approved.some((done) => done.titleId === title.id));

  return (
    <PortalPage>
      <PageMasthead title="Surrender requests">
        <p>
          Holders who want to hand a title back and collect their cargo wait here. Approving co-signs the
          surrender and retires the title on Cardano.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {approved.length ? (
        <section aria-labelledby="approved-heading" className="panel grid gap-5 p-6 sm:p-8">
          <h2 id="approved-heading" className="type-title text-xl">
            Approved just now
          </h2>
          <ul className="grid gap-6">
            {approved.map((done) => (
              <li
                key={done.titleId}
                className="grid gap-3 border-t border-line/70 pt-5 first:border-0 first:pt-0"
              >
                <p className="font-medium text-ink">
                  Bill {done.blNumber}{" "}
                  <Link
                    href={`/carrier/titles/${done.titleId}`}
                    className="type-figures rounded-sm font-normal text-muted underline underline-offset-4"
                  >
                    {shortId(done.titleId)}
                  </Link>
                </p>
                <TransactionStatus transactionId={done.transactionId} label="Surrender" />
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {requests.isPending ? (
        <div role="status" className="panel grid gap-4 p-5">
          <span className="sr-only">Loading surrender requests</span>
          {Array.from({ length: 3 }, (_, row) => (
            <Skeleton key={row} className="h-6 w-full" />
          ))}
        </div>
      ) : requests.isError && !rows.length ? (
        <QueueError error={requests.error} onRetry={() => void requests.refetch()} />
      ) : waiting.length === 0 ? (
        <EmptyState title="No surrender requests">
          <p>
            When a holder asks to surrender a title, the request appears here for your approval. Nothing is
            waiting now.
          </p>
        </EmptyState>
      ) : (
        <>
          <Table aria-label="Surrender requests">
            <thead>
              <tr>
                <Th>Title</Th>
                <Th>Holder</Th>
                <Th>Requested</Th>
                <Th>Approval</Th>
              </tr>
            </thead>
            <tbody>
              {waiting.map((title) => (
                <RequestRow
                  key={title.id}
                  title={title}
                  onApproved={(transactionId) =>
                    setApproved((list) => [
                      ...list,
                      { titleId: title.id, blNumber: title.blNumber, transactionId },
                    ])
                  }
                />
              ))}
            </tbody>
          </Table>
          {requests.hasNextPage ? (
            <div>
              <Button
                variant="secondary"
                busy={requests.isFetchingNextPage}
                onClick={() => void requests.fetchNextPage()}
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

function RequestRow({
  title,
  onApproved,
}: {
  title: TitleSummary;
  onApproved: (transactionId: string) => void;
}) {
  const request = title.surrenderRequest;
  const free = !title.pledged && !title.listed;
  const reasonId = `not-free-${title.id.slice(0, 12)}`;

  // One key per approval, kept across retries, so a repeat cannot build a second transaction.
  const idempotencyKey = useRef<string | null>(null);
  const approve = useMutation({
    mutationFn: (requestId: string) => {
      idempotencyKey.current ??= crypto.randomUUID();
      return approveSurrender(title.id, requestId, idempotencyKey.current);
    },
    onSuccess: (started) => {
      idempotencyKey.current = null;
      onApproved(started.transactionId);
    },
  });
  const failure = approve.isError ? explainError(approve.error) : null;

  return (
    <tr className="align-top">
      <Td>
        <Link
          href={`/carrier/titles/${title.id}`}
          className="rounded-sm font-medium text-ink underline underline-offset-4"
        >
          Bill {title.blNumber}
        </Link>
        <span className="block text-sm text-muted">{shortId(title.id)}</span>
        {free ? null : (
          <span className="mt-1.5 flex flex-wrap gap-1.5">
            {title.pledged ? <Badge tone="accent">Pledged</Badge> : null}
            {title.listed ? <Badge tone="accent">Listed</Badge> : null}
          </span>
        )}
      </Td>
      <Td>{title.holder.name}</Td>
      <Td className="whitespace-nowrap">{request ? formatDateTime(request.requestedAt) : "Not known"}</Td>
      <Td>
        <div className="grid max-w-sm justify-items-start gap-2">
          {free && request ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  size="sm"
                  busy={approve.isPending}
                  aria-label={`Approve and co-sign the surrender of bill ${title.blNumber}`}
                >
                  Approve and co-sign
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent
                title="Approve this surrender?"
                description={
                  <>
                    This burns the title token. It cannot be undone. Bill {title.blNumber}, held by{" "}
                    {title.holder.name}, will be retired on Cardano and can never be pledged or sold again.
                  </>
                }
              >
                <AlertDialogCancel className={buttonClass("secondary", "md")}>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonClass("danger", "md")}
                  onClick={() => approve.mutate(request.id)}
                >
                  Approve and co-sign
                </AlertDialogAction>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <>
              <Button size="sm" disabled aria-describedby={reasonId}>
                Approve and co-sign
              </Button>
              <p id={reasonId} className="text-sm text-muted">
                {free ? "The request's details are missing. Reload the page." : `${NOT_FREE}.`}
              </p>
            </>
          )}
          {failure ? (
            <Notice tone="refused" role="alert" className="text-sm">
              <strong className="font-semibold">Not approved.</strong> {failure.message}
              {failure.detail ? ` ${failure.detail}` : ""}
            </Notice>
          ) : null}
        </div>
      </Td>
    </tr>
  );
}

function QueueError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { message, requestId, retry } = explainError(error);
  return (
    <ErrorState
      title="The surrender requests could not be loaded"
      message={message}
      requestId={requestId}
      onRetry={retry === "safe" ? onRetry : undefined}
    />
  );
}
