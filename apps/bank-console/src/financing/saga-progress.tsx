import {
  Card,
  CardTitle,
  ErrorState,
  LoadingState,
  Notice,
  Stepper,
  TxProgress,
  type Step,
} from "@clearshade/ui";

import { Link } from "react-router";

import { useSaga, type Saga } from "../api/financing";
import { explainError } from "../api/problem";
import { useConfig } from "../providers";
import { ExplorerLink } from "./explorer-link";
import { sagaSummary, sagaToSteps } from "./saga-steps";

/**
 * The loan's steps across both chains, as the node reports them. Keeps up by itself.
 * `linkToLoan` adds a link to the loan the saga made; the loan's own page leaves it out.
 */
export function SagaProgress({ sagaId, linkToLoan = true }: { sagaId: string; linkToLoan?: boolean }) {
  const saga = useSaga(sagaId);

  if (saga.isError && !saga.data) {
    const { message, requestId } = explainError(saga.error);
    return (
      <ErrorState
        title="The loan’s progress could not be loaded"
        message={message}
        requestId={requestId}
        onRetry={() => void saga.refetch()}
      />
    );
  }
  if (!saga.data) return <LoadingState label="Loading the loan’s progress" />;
  return <SagaSteps saga={saga.data} stale={saga.isError} linkToLoan={linkToLoan} />;
}

export function SagaSteps({
  saga,
  stale = false,
  linkToLoan = true,
}: {
  saga: Saga;
  stale?: boolean;
  linkToLoan?: boolean;
}) {
  const { explorers } = useConfig();
  const summary = sagaSummary(saga);
  const pledge = saga.pledge;

  const steps: Step[] = sagaToSteps(saga).map((step) => ({
    id: step.id,
    label: step.label,
    status: step.status,
    ...(step.note || step.tx
      ? {
          detail: (
            <>
              {step.note ? <span className="block">{step.note}</span> : null}
              {step.tx ? <ExplorerLink chain={step.tx.chain} hash={step.tx.hash} /> : null}
            </>
          ),
        }
      : {}),
  }));

  return (
    <Card aria-labelledby="saga-heading" className="grid gap-5">
      <CardTitle id="saga-heading">Loan progress</CardTitle>

      <Notice tone={summary.tone} role="status">
        {summary.text}
      </Notice>
      {stale ? (
        <Notice role="status">
          Your node is not answering just now. This is the last state it reported.
        </Notice>
      ) : null}
      {saga.recovered ? (
        <Notice>
          Your node restarted during this loan. It rebuilt its state from its own records and both chains
          before it went on.
        </Notice>
      ) : null}

      <Stepper label="Steps of this loan" steps={steps} />

      {linkToLoan && saga.state === "completed" && saga.loanId ? (
        <p>
          <Link
            to={`/portfolio/${saga.loanId}`}
            className="rounded-sm font-medium underline underline-offset-4"
          >
            Open the loan in the portfolio
          </Link>
        </p>
      ) : null}

      {pledge && pledge.status !== "confirmed" && saga.state !== "compensated" ? (
        <section aria-labelledby="pledge-tx-heading" className="grid gap-3 border-t border-line pt-5">
          <h3 id="pledge-tx-heading" className="font-medium">
            The pledge transaction on Cardano
          </h3>
          <TxProgress
            label="Pledge"
            chain="cardano"
            status={pledge.status}
            txHash={pledge.txHash ?? undefined}
            txUrlTemplate={explorers.cardanoTx}
            confirmations={pledge.confirmations}
            validTo={pledge.validTo}
            error={
              pledge.status === "failed" || pledge.status === "expired"
                ? {
                    message:
                      pledge.status === "expired"
                        ? "The pledge transaction was not confirmed in time."
                        : "The pledge transaction was refused.",
                    nodeMessage: pledge.nodeMessage,
                  }
                : undefined
            }
          />
        </section>
      ) : null}
    </Card>
  );
}
