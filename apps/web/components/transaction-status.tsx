"use client";

import { Notice, Skeleton, Stepper, type Step, type StepStatus } from "@clearshade/ui";
import { useEffect, useState } from "react";

import { explainError } from "@/lib/api/problem";
import type { Transaction, TxStatus } from "@/lib/api/transactions";
import { config } from "@/lib/config";
import { useTransaction } from "@/lib/hooks/use-transaction";

/*
 * Where one on-chain action has got to: built, signed, submitted, confirmed (DESIGN §11.2).
 *
 * A plain version for the carrier portal. #35 builds the shared `TxProgress` in `packages/ui`
 * (signature list, countdown, both chains); this file then becomes a thin wrapper around it.
 */

const ORDER = ["built", "signed", "submitted", "confirmed"] as const;
type Moving = (typeof ORDER)[number];
const LABELS: Record<Moving, string> = {
  built: "Built",
  signed: "Signed",
  submitted: "Submitted",
  confirmed: "Confirmed",
};

const isMoving = (status: TxStatus): status is Moving => (ORDER as readonly string[]).includes(status);

/** The step that was under way when a transaction stopped, when the page never saw it moving. */
const ASSUMED_BEFORE: Record<"expired" | "failed", Moving> = { expired: "built", failed: "signed" };

function sentence(label: string, transaction: Transaction): string {
  switch (transaction.status) {
    case "built":
      return `${label}: the transaction is built and is being signed.`;
    case "signed":
      return `${label}: the transaction is signed and is being sent to Cardano.`;
    case "submitted": {
      const blocks = transaction.confirmations;
      return blocks
        ? `${label}: sent to Cardano. ${blocks.have} of ${blocks.need} blocks have confirmed it.`
        : `${label}: sent to Cardano. Waiting for blocks to confirm it.`;
    }
    case "confirmed":
      return `${label}: confirmed on Cardano.`;
    case "expired":
      return `${label}: the transaction ran out of time before it was sent. Nothing was recorded on Cardano.`;
    case "failed":
      return `${label}: the transaction failed. Nothing was recorded on Cardano.`;
  }
}

export function TransactionStatus({
  transactionId,
  label,
  className,
}: {
  transactionId: string;
  /** The action in the user's words: "Issue title", "Surrender". */
  label: string;
  className?: string;
}) {
  const { data: transaction, error } = useTransaction(transactionId);

  // The last state seen before a failure says which step failed.
  const [lastMoving, setLastMoving] = useState<Moving>();
  const status = transaction?.status;
  useEffect(() => {
    if (status && isMoving(status)) setLastMoving(status);
  }, [status]);

  if (!transaction) {
    if (error) {
      return (
        <Notice tone="refused" role="alert" className={className}>
          <strong className="font-semibold">The progress of this transaction could not be read.</strong>{" "}
          {explainError(error).message}
        </Notice>
      );
    }
    return (
      <div role="status" className={className}>
        <span className="sr-only">Reading the transaction&rsquo;s progress</span>
        <Skeleton className="h-28 w-full max-w-md" />
      </div>
    );
  }

  const stopped = transaction.status === "expired" || transaction.status === "failed";
  const reached: Moving = isMoving(transaction.status)
    ? transaction.status
    : (lastMoving ?? ASSUMED_BEFORE[transaction.status]);
  const reachedIndex = ORDER.indexOf(reached);

  const steps: Step[] = ORDER.map((id, index) => {
    let stepStatus: StepStatus;
    if (transaction.status === "confirmed" || index <= reachedIndex) stepStatus = "done";
    else if (index === reachedIndex + 1) stepStatus = stopped ? "failed" : "current";
    else stepStatus = "upcoming";

    const blocks = transaction.confirmations;
    return {
      id,
      label: LABELS[id],
      status: stepStatus,
      ...(id === "confirmed" && transaction.status === "submitted" && blocks
        ? { detail: `${blocks.have} of ${blocks.need} blocks` }
        : {}),
    };
  });

  return (
    <div className={className}>
      <div className="grid gap-4">
        <Stepper steps={steps} label={`${label}: progress`} />

        {/* One polite announcement per change of state. */}
        <p role="status" className={stopped ? "font-medium text-danger" : "text-muted"}>
          {sentence(label, transaction)}
        </p>

        {transaction.error ? (
          <Notice tone="refused" className="grid gap-2">
            <p>
              <strong className="font-semibold">{transaction.error.title}</strong>
              {transaction.error.detail ? ` ${transaction.error.detail}` : ""}
            </p>
            {transaction.error.nodeMessage ? (
              <>
                <p className="text-sm font-medium">Rejected by the Cardano node:</p>
                <pre
                  tabIndex={0}
                  className="type-figures max-h-60 overflow-auto rounded-control bg-surface p-3 text-[0.8125rem] whitespace-pre-wrap"
                >
                  {transaction.error.nodeMessage}
                </pre>
              </>
            ) : null}
          </Notice>
        ) : null}

        {transaction.txHash ? (
          <p>
            <a
              href={config.cardanoTxUrl(transaction.txHash)}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-sm font-medium text-ink underline underline-offset-4"
            >
              View the transaction on a block explorer
            </a>
          </p>
        ) : null}
      </div>
    </div>
  );
}
