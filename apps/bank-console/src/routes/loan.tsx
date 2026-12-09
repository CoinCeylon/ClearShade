import { Badge, Card, CardTitle, ErrorState, LoadingState, PrivacyLabel } from "@clearshade/ui";
import { Link, useParams } from "react-router";

import { useLoan, type LoanDetail, type LoanEvent } from "../api/loans";
import { ApiError, explainError } from "../api/problem";
import { Enforce } from "../financing/enforce";
import { ExplorerLink } from "../financing/explorer-link";
import { SagaProgress } from "../financing/saga-progress";
import {
  CLAIM_STATE_WORDS,
  COLLATERAL_WORDS,
  LOAN_EVENT_WORDS,
  LOAN_STATE_WORDS,
  TITLE_STATE_WORDS,
} from "../financing/words";
import { formatAmount, formatDate, formatDateTime } from "../format";
import { usePageTitle } from "../page-title";
import { loanTone } from "./portfolio";

/** One loan: what the bank lent, where the loan and its claim stand, and everything that happened. */
export function LoanPage() {
  usePageTitle("Loan");
  const { loanId = "" } = useParams();
  const loan = useLoan(loanId);

  if (loan.isError && !loan.data) {
    const missing = loan.error instanceof ApiError && loan.error.status === 404;
    const { message, requestId } = explainError(loan.error);
    return (
      <>
        <BackToPortfolio />
        <ErrorState
          title={missing ? "Your bank has no loan with this ID" : "The loan could not be loaded"}
          message={missing ? "It may belong to another bank, or the address may be mistyped." : message}
          requestId={requestId}
          onRetry={missing ? undefined : () => void loan.refetch()}
        />
      </>
    );
  }
  if (!loan.data) {
    return (
      <>
        <BackToPortfolio />
        <LoadingState label="Loading the loan" />
      </>
    );
  }
  return <Detail detail={loan.data} />;
}

function BackToPortfolio() {
  return (
    <p>
      <Link to="/portfolio" className="rounded-sm font-medium underline underline-offset-4">
        Back to the portfolio
      </Link>
    </p>
  );
}

/** The latest event of one kind that has a transaction. */
function txOf(timeline: LoanEvent[], ...kinds: LoanEvent["kind"][]) {
  return timeline.findLast((event) => kinds.includes(event.kind) && event.tx)?.tx ?? null;
}

function Detail({ detail }: { detail: LoanDetail }) {
  const { loan, timeline, sagaId } = detail;
  // What settled the loan, and what freed the shipment: the two links an auditor asks for.
  const settled =
    loan.state === "repaid" ? txOf(timeline, "payment_received", "pledge_released", "title_released") : null;
  const enforced = loan.state === "enforced" ? txOf(timeline, "enforced") : null;
  const released = loan.claimState === "released" ? txOf(timeline, "claim_released") : null;

  return (
    <>
      <BackToPortfolio />

      <div className="grid gap-3">
        <h1 className="type-title text-3xl">Loan to {loan.exporter}</h1>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="private-bank" />
          The client, the amount and the tenor are never sent to the platform.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card aria-labelledby="loan-state-heading" className="grid content-start gap-2">
          <h2 id="loan-state-heading" className="text-sm text-muted">
            Loan
          </h2>
          <p>
            <Badge tone={loanTone(loan.state)} className="text-base">
              {LOAN_STATE_WORDS[loan.state]}
            </Badge>
          </p>
          {settled ? <ExplorerLink chain={settled.chain} hash={settled.hash} /> : null}
          {enforced ? <ExplorerLink chain={enforced.chain} hash={enforced.hash} /> : null}
        </Card>
        <Card aria-labelledby="claim-state-heading" className="grid content-start gap-2">
          <h2 id="claim-state-heading" className="text-sm text-muted">
            Claim in the financing registry
          </h2>
          <p>
            <Badge tone={loan.claimState === "live" ? "accent" : "neutral"} className="text-base">
              {CLAIM_STATE_WORDS[loan.claimState]}
            </Badge>
          </p>
          {released ? <ExplorerLink chain={released.chain} hash={released.hash} /> : null}
          <p className="text-sm text-muted">
            {loan.claimState === "live"
              ? `No other member bank can lend on this shipment. The claim expires on ${formatDate(loan.claimExpiresAt)}.${loan.state === "enforced" ? " Release it on the Claims page once the goods are realised." : ""}`
              : loan.claimState === "released"
                ? "The shipment is free: any member bank can lend on it again."
                : "The claim ran out, so the registry counts the shipment as free."}
          </p>
        </Card>
      </div>

      <Card aria-labelledby="loan-terms-heading" className="grid gap-3">
        <CardTitle id="loan-terms-heading">Terms</CardTitle>
        <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted">Client reference</dt>
          <dd className="type-figures">{loan.clientRef || "None"}</dd>
          <dt className="text-muted">Amount</dt>
          <dd className="type-figures">{formatAmount(loan.amount, loan.currency)}</dd>
          <dt className="text-muted">Tenor</dt>
          <dd>{loan.tenorDays} days</dd>
          <dt className="text-muted">Collateral</dt>
          <dd>{COLLATERAL_WORDS[loan.collateral]}</dd>
          <dt className="text-muted">Enforceable on Cardano after</dt>
          <dd>
            {loan.enforceableAfter
              ? formatDate(loan.enforceableAfter)
              : "No date: a claim-only loan locks nothing on Cardano"}
          </dd>
          <dt className="text-muted">Title on Cardano</dt>
          <dd className="grid gap-1">
            {loan.titleId ? (
              <>
                <span className="type-figures break-all">{loan.titleId}</span>
                <span className="flex flex-wrap items-center gap-2">
                  {loan.titleState ? <Badge>{TITLE_STATE_WORDS[loan.titleState]}</Badge> : null}
                  <PrivacyLabel kind="public-cardano" />
                </span>
              </>
            ) : (
              "No title: the bill of lading is on paper"
            )}
          </dd>
        </dl>
      </Card>

      <Enforce detail={detail} />

      <Card aria-labelledby="loan-timeline-heading" className="grid gap-4">
        <CardTitle id="loan-timeline-heading">What happened</CardTitle>
        {timeline.length === 0 ? (
          <p className="text-muted">Your node has recorded nothing for this loan yet.</p>
        ) : (
          <ol aria-label="Events of this loan" className="grid gap-3">
            {timeline.map((event, index) => (
              <li
                key={`${event.kind}-${event.at}-${index}`}
                className="grid gap-0.5 border-l-2 border-line pl-4"
              >
                <span className="font-medium">{LOAN_EVENT_WORDS[event.kind]}</span>
                <span className="text-sm text-muted">{formatDateTime(event.at)}</span>
                {event.tx ? (
                  <span className="text-sm">
                    <ExplorerLink chain={event.tx.chain} hash={event.tx.hash} />
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </Card>

      {/* How the loan was made. Shown while the loan is as the saga left it; later states are above. */}
      {sagaId && loan.state === "active" ? <SagaProgress sagaId={sagaId} linkToLoan={false} /> : null}
    </>
  );
}
