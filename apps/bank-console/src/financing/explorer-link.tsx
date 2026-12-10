import { txUrl } from "@clearshade/ui";

import { shortId } from "../format";
import { useConfig } from "../providers";

const CHAIN_NAME = { cardano: "Cardano", midnight: "Midnight" } as const;

/**
 * A link to one transaction on a block explorer. The address comes from the node's configuration
 * (https only, checked in src/config.ts), and the explorer is told nothing about this page.
 */
export function ExplorerLink({ chain, hash }: { chain: "cardano" | "midnight"; hash: string }) {
  const { explorers } = useConfig();
  const href = txUrl(chain === "cardano" ? explorers.cardanoTx : explorers.midnightTx, hash);
  const text = `${CHAIN_NAME[chain]} transaction ${shortId(hash)}`;
  if (!href) return <span className="type-figures">{text}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="type-figures rounded-sm font-medium text-ink underline underline-offset-4"
    >
      {text}
      <span className="sr-only"> (opens the {CHAIN_NAME[chain]} explorer in a new tab)</span>
    </a>
  );
}
