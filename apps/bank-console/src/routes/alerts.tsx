import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  Notice,
  PrivacyLabel,
} from "@clearshade/ui";
import { Link } from "react-router";

import { useAcknowledgeAlert, useAlerts, type Alert } from "../api/loans";
import { explainError } from "../api/problem";
import { ALERT_WORDS } from "../financing/words";
import { formatDateTime } from "../format";
import { usePageTitle } from "../page-title";

/** Differences the node found between the bank's loans, its claims on Midnight and its pledges on Cardano. */
export function Alerts() {
  usePageTitle("Alerts");
  const alerts = useAlerts();
  const acknowledge = useAcknowledgeAlert();
  const failure = acknowledge.isError ? explainError(acknowledge.error) : null;

  const lastRun = alerts.data?.lastRunAt
    ? `Last comparison: ${formatDateTime(alerts.data.lastRunAt)}.`
    : "Your node has not made its first comparison yet.";
  // What still needs an officer comes first; within each group, the newest first.
  const items = [...(alerts.data?.items ?? [])].sort(
    (a, b) =>
      Number(a.acknowledgedAt !== null) - Number(b.acknowledgedAt !== null) ||
      b.raisedAt.localeCompare(a.raisedAt),
  );

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Alerts</h1>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="private-bank" />
          Every 10 minutes your node compares its loans, its claims on Midnight and its pledges on Cardano.
        </p>
      </div>

      {failure ? (
        <Notice tone="refused" role="alert">
          The alert was not acknowledged. {failure.message}
        </Notice>
      ) : null}

      {alerts.isError && !alerts.data ? (
        <ErrorState
          title="The alerts could not be loaded"
          message={explainError(alerts.error).message}
          requestId={explainError(alerts.error).requestId}
          onRetry={() => void alerts.refetch()}
        />
      ) : !alerts.data ? (
        <LoadingState label="Loading the alerts" />
      ) : items.length === 0 ? (
        <EmptyState title="No differences found">
          <p>Every open loan has a live claim, and every pledge has a claim. {lastRun}</p>
        </EmptyState>
      ) : (
        <>
          <p className="text-muted">{lastRun}</p>
          <ul aria-label="Alerts" className="grid gap-4">
            {items.map((alert) => (
              <AlertCard
                key={alert.id}
                alert={alert}
                busy={acknowledge.isPending && acknowledge.variables === alert.id}
                onAcknowledge={() => acknowledge.mutate(alert.id)}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function AlertCard({
  alert,
  busy,
  onAcknowledge,
}: {
  alert: Alert;
  busy: boolean;
  onAcknowledge: () => void;
}) {
  const words = ALERT_WORDS[alert.kind];
  const done = alert.acknowledgedAt !== null;
  return (
    <li>
      <Card className={`grid gap-3 ${done ? "" : "border-danger/40"}`}>
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="type-title text-xl">{words.title}</h2>
          <Badge tone={done ? "neutral" : "refused"}>{done ? "Acknowledged" : "Needs attention"}</Badge>
        </div>
        <p className="max-w-[70ch]">{words.meaning}</p>
        <p className="text-sm text-muted">
          Found {formatDateTime(alert.raisedAt)}
          {alert.acknowledgedAt ? `. Acknowledged ${formatDateTime(alert.acknowledgedAt)}.` : "."}
        </p>
        <div className="flex flex-wrap items-center gap-4">
          {alert.loanId ? (
            <Link
              to={`/portfolio/${alert.loanId}`}
              className="rounded-sm font-medium underline underline-offset-4"
            >
              Open the loan
            </Link>
          ) : null}
          {alert.claimId ? (
            <Link to="/claims" className="rounded-sm font-medium underline underline-offset-4">
              Open the claims
            </Link>
          ) : null}
          {done ? null : (
            <Button variant="secondary" busy={busy} onClick={onAcknowledge}>
              {busy ? "Acknowledging" : "Acknowledge"}
            </Button>
          )}
        </div>
      </Card>
    </li>
  );
}
