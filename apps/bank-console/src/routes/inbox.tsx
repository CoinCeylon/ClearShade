import {
  Badge,
  EmptyState,
  ErrorState,
  Field,
  LoadingState,
  Notice,
  PrivacyLabel,
  Select,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { Link, useSearchParams } from "react-router";

import { REQUEST_STATUSES, useInbox, type RequestStatus } from "../api/financing";
import { explainError } from "../api/problem";
import { KIND_WORDS, STATUS_WORDS } from "../financing/words";
import { formatDateTime, shortId } from "../format";
import { usePageTitle } from "../page-title";
import { useConfig } from "../providers";

const isStatus = (value: string | null): value is RequestStatus =>
  (REQUEST_STATUSES as readonly string[]).includes(value ?? "");

/** Financing requests that exporters have sent to this bank. */
export function Inbox() {
  usePageTitle("Inbox");
  const { displayName } = useConfig();
  const [params, setParams] = useSearchParams();
  const chosen = params.get("status");
  const status = isStatus(chosen) ? chosen : "all";
  const inbox = useInbox(status);

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Inbox</h1>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="off-chain" />
          Shared with your bank by the exporter.
        </p>
      </div>

      <div className="max-w-xs">
        <Field id="inbox-status" label="Show">
          <Select
            id="inbox-status"
            value={status}
            onChange={(event) => {
              const next = event.target.value;
              setParams(next === "all" ? {} : { status: next }, { replace: true });
            }}
          >
            <option value="all">All requests</option>
            {REQUEST_STATUSES.map((value) => (
              <option key={value} value={value}>
                {STATUS_WORDS[value]}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      {inbox.data && !inbox.data.feedReachable ? (
        <Notice tone="refused" role="status">
          Your node cannot reach the platform, so new requests are not arriving. The requests it already
          received are shown below.
        </Notice>
      ) : null}

      {inbox.isError ? (
        <ErrorState
          title="The inbox could not be loaded"
          message={explainError(inbox.error).message}
          requestId={explainError(inbox.error).requestId}
          onRetry={() => void inbox.refetch()}
        />
      ) : !inbox.data ? (
        <LoadingState label="Loading the inbox" />
      ) : inbox.data.items.length === 0 ? (
        status === "all" ? (
          <EmptyState title="No financing requests yet">
            <p>
              No financing requests for {displayName} yet. New requests arrive from the platform event feed.
            </p>
          </EmptyState>
        ) : (
          <EmptyState title="No requests with this status">
            <p>Choose “All requests” to see everything {displayName} has received.</p>
          </EmptyState>
        )
      ) : (
        <Table aria-label="Financing requests">
          <thead>
            <tr>
              <Th>Received</Th>
              <Th>Exporter</Th>
              <Th>Title</Th>
              <Th>Kind</Th>
              <Th>Status</Th>
            </tr>
          </thead>
          <tbody>
            {inbox.data.items.map((item) => (
              <tr key={item.id}>
                <Td className="whitespace-nowrap">{formatDateTime(item.receivedAt)}</Td>
                <Td>
                  <Link
                    to={`/inbox/${item.id}`}
                    className="rounded-sm font-medium underline underline-offset-4"
                  >
                    {item.exporter}
                  </Link>
                </Td>
                <Td>{item.titleId ? shortId(item.titleId) : "No title"}</Td>
                <Td>{KIND_WORDS[item.kind]}</Td>
                <Td>
                  <Badge
                    tone={
                      item.status === "financed"
                        ? "ok"
                        : item.status === "awaiting_decision" || item.status === "in_progress"
                          ? "accent"
                          : "neutral"
                    }
                  >
                    {STATUS_WORDS[item.status]}
                  </Badge>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}
