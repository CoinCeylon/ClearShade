import { Badge, Button, Card, ErrorState, LoadingState, Notice, PrivacyLabel } from "@clearshade/ui";
import { useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { useDueDiligence, type ApprovalResult, type DueDiligence } from "../api/financing";
import { ApiError, explainError } from "../api/problem";
import { useSession } from "../api/session";
import { ApproveForm } from "../financing/approve-form";
import { DeclineButton } from "../financing/decline";
import { allClear, DueDiligencePanel } from "../financing/due-diligence";
import { SagaProgress } from "../financing/saga-progress";
import { KIND_WORDS, STATUS_WORDS } from "../financing/words";
import { formatDate, formatDateTime } from "../format";
import { usePageTitle } from "../page-title";

/** One financing request: what the node checked, and the officer's decision. */
export function RequestPage() {
  usePageTitle("Financing request");
  const { id = "" } = useParams();
  const report = useDueDiligence(id);

  if (report.isError && !report.data) {
    const missing = report.error instanceof ApiError && report.error.status === 404;
    const { message, requestId } = explainError(report.error);
    return (
      <>
        <BackToInbox />
        <ErrorState
          title={missing ? "Your bank has no request with this ID" : "The request could not be loaded"}
          message={missing ? "It may belong to another bank, or the address may be mistyped." : message}
          requestId={requestId}
          onRetry={missing ? undefined : () => void report.refetch()}
        />
      </>
    );
  }
  if (!report.data) {
    return (
      <>
        <BackToInbox />
        <LoadingState label="Loading the request and your node’s checks" />
      </>
    );
  }
  return (
    <Request report={report.data} checking={report.isFetching} onCheckAgain={() => void report.refetch()} />
  );
}

function BackToInbox() {
  return (
    <p>
      <Link to="/inbox" className="rounded-sm font-medium underline underline-offset-4">
        Back to the inbox
      </Link>
    </p>
  );
}

function Request({
  report,
  checking,
  onCheckAgain,
}: {
  report: DueDiligence;
  checking: boolean;
  onCheckAgain: () => void;
}) {
  const { request, registry } = report;
  const session = useSession();
  // What the screen offers. The node is what refuses an officer who may not decide.
  const mayDecide = session.data?.officer.role === "approver";
  const [approved, setApproved] = useState<ApprovalResult | null>(null);

  // Straight after approval the list may not have caught up; the saga's ID from the answer is enough.
  const sagaId = request.sagaId ?? approved?.sagaId ?? null;
  const open = request.status === "awaiting_decision" && !approved;

  // The form or the dialog that held focus is gone after a decision. Focus goes to what happened.
  const outcome = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (wasOpen.current && !open) outcome.current?.focus();
    wasOpen.current = open;
  }, [open]);

  return (
    <>
      <BackToInbox />

      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="type-title text-3xl">Financing request</h1>
          <Badge tone={request.status === "financed" ? "ok" : open ? "accent" : "neutral"}>
            {approved && request.status === "awaiting_decision"
              ? STATUS_WORDS.in_progress
              : STATUS_WORDS[request.status]}
          </Badge>
        </div>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="off-chain" />
          Shared with your bank by the exporter.
        </p>
        <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted">Exporter</dt>
          <dd className="font-medium">{request.exporter}</dd>
          <dt className="text-muted">Asked for</dt>
          <dd>{KIND_WORDS[request.kind]}</dd>
          <dt className="text-muted">Title on Cardano</dt>
          <dd className="type-figures break-all">
            {request.titleId ?? "No title: the bill of lading is on paper"}
          </dd>
          <dt className="text-muted">Received</dt>
          <dd>{formatDateTime(request.receivedAt)}</dd>
        </dl>
      </div>

      <DueDiligencePanel report={report} />

      {approved || request.status === "declined" ? (
        <div ref={outcome} tabIndex={-1} className="rounded-md outline-none">
          {approved ? (
            <Notice tone="ok" role="status">
              Approved. Your node set the claim’s expiry to {formatDate(approved.claimExpiresAt)}
              {approved.enforceableAfter
                ? ` and the enforcement date to ${formatDate(approved.enforceableAfter)}`
                : ""}
              .
            </Notice>
          ) : (
            <Notice>Your bank declined this request.</Notice>
          )}
        </div>
      ) : null}

      {sagaId ? <SagaProgress sagaId={sagaId} /> : null}

      {open ? (
        <>
          {registry.result === "already_financed" ? (
            <Card aria-labelledby="refused-heading" className="grid gap-3 border-danger/40">
              <h2 id="refused-heading" className="type-title text-2xl text-danger">
                Already financed by a member bank
              </h2>
              <p className="max-w-[60ch]">ClearShade cannot tell you which bank. Decline this request.</p>
              <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
                <PrivacyLabel kind="private-bank" />
                The registry on Midnight answers yes or no, and nothing else.
              </p>
            </Card>
          ) : !allClear(report) ? (
            <Notice tone="refused" role="status">
              Approval is not offered: not every check passed. Check again after the cause is fixed, or
              decline the request.
            </Notice>
          ) : mayDecide ? (
            <ApproveForm request={request} onApproved={setApproved} />
          ) : null}

          {!mayDecide ? (
            <Notice role="status">
              You can read this request. Only an officer with the approver role can approve or decline it.
            </Notice>
          ) : null}

          <div className="flex flex-wrap gap-3">
            <Button variant="secondary" busy={checking} disabled={checking} onClick={onCheckAgain}>
              {checking ? "Checking" : "Check again"}
            </Button>
            {mayDecide ? <DeclineButton request={request} /> : null}
          </div>
        </>
      ) : null}
    </>
  );
}
