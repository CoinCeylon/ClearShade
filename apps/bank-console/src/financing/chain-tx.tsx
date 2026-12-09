import { TxProgress } from "@clearshade/ui";

import type { TxState } from "../api/tx";
import { useConfig } from "../providers";
import { SIGNER_WORDS } from "./words";

/**
 * One Cardano transaction of the bank node, as the node reports it: built, signed, sent,
 * confirmed. `label` names the action and the title, so two on one page can be told apart.
 */
export function ChainTx({ label, tx }: { label: string; tx: TxState }) {
  const { explorers } = useConfig();
  const stopped = tx.status === "failed" || tx.status === "expired";
  return (
    <TxProgress
      label={label}
      chain="cardano"
      status={tx.status}
      txHash={tx.txHash ?? undefined}
      txUrlTemplate={explorers.cardanoTx}
      signatures={tx.signatures?.map(({ signer, done }) => ({ role: SIGNER_WORDS[signer], done }))}
      confirmations={tx.confirmations}
      validTo={tx.validTo}
      error={
        stopped
          ? {
              message:
                tx.status === "expired"
                  ? "The transaction was not signed and sent in time. Nothing changed on Cardano."
                  : "The transaction was refused. Nothing changed on Cardano.",
              nodeMessage: tx.nodeMessage,
            }
          : undefined
      }
    />
  );
}
