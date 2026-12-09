"use client";

import { Notice, Skeleton, TxProgress } from "@clearshade/ui";

import { explainError } from "@/lib/api/problem";
import { useTransaction } from "@/lib/hooks/use-transaction";

/**
 * Follows one platform transaction and shows it with the shared `TxProgress` (DESIGN §11.2).
 * The drawing is in `packages/ui`; this part only asks the platform and covers the time before
 * the first answer.
 */
export function TransactionStatus({
  transactionId,
  label,
  className,
}: {
  transactionId: string;
  /** The action in the user's words: "Issue title", "Surrender". Left out, the transaction's purpose names it. */
  label?: string;
  className?: string;
}) {
  const { progress, error } = useTransaction(transactionId, label);

  if (!progress) {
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

  return <TxProgress {...progress} className={className} />;
}
