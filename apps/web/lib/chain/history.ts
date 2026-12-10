import { deployments as configured, type PublicDeployments } from "./deployments";
import { assetTxs, ChainError, txInfo, type AssetTx, type TxInfo, type TxOutput } from "./koios";
import { DatumError } from "./plutus-json";
import { decodeTitleDatum, type TitleDatum } from "./title-datum";
import { TITLE_ID } from "./title-id";

/*
 * A title's history, read from Cardano: every transaction that minted, moved or burned its token,
 * turned into an event.
 *
 * An event is worked out from what the datum was before the transaction and what it is after
 * (issue #48), not from redeemers, so nothing is needed beyond the title datum reader. As with the
 * title itself (DESIGN §5.6), a datum is believed only on the one output that holds the token at
 * the title contract's address. A change that fits no rule is shown as "Unrecognised change",
 * never hidden.
 */

export type TitleEventKind =
  | "issued"
  | "transferred"
  | "pledged"
  | "pledge-released"
  | "enforced"
  | "listed"
  | "listing-cancelled"
  | "sold-atomic-swap"
  | "sold-bank-confirmed"
  | "surrendered"
  | "unrecognised";

/** The event names, as the platform's title events and the portal timelines spell them. */
export const EVENT_LABEL: Record<TitleEventKind, string> = {
  issued: "Issued",
  transferred: "Transferred",
  pledged: "Pledged",
  "pledge-released": "Pledge released",
  enforced: "Enforced",
  listed: "Listed",
  "listing-cancelled": "Listing cancelled",
  "sold-atomic-swap": "Sold (atomic swap)",
  "sold-bank-confirmed": "Sold (bank-confirmed release)",
  surrendered: "Surrendered",
  unrecognised: "Unrecognised change",
};

export type TitleEvent = {
  txHash: string;
  blockHeight: number;
  /** Milliseconds since 1970: the time of the block. */
  time: number;
  kind: TitleEventKind;
  /** Who holds the title after the event. Null when the token is gone or its datum cannot be read. */
  holderAfter: string | null;
};

type Token = { policyId: string; assetName: string; address: string };

/** The title on one side of a transaction: not there, there but not to be believed, or read. */
type Side = { state: "absent" } | { state: "unreadable" } | { state: "ok"; datum: TitleDatum };

const isToken = (asset: { policyId: string; assetName: string }, token: Token) =>
  asset.policyId === token.policyId && asset.assetName === token.assetName;

function side(outputs: TxOutput[], token: Token): Side {
  const found = outputs.filter((output) => output.assets.some((asset) => isToken(asset, token)));
  const [output] = found;
  if (!output) return { state: "absent" };
  const held = output.assets.filter((asset) => isToken(asset, token));
  if (
    found.length > 1 ||
    output.address !== token.address ||
    held.length !== 1 ||
    held[0]?.quantity !== "1" ||
    output.inlineDatum === null ||
    output.inlineDatum === undefined
  )
    return { state: "unreadable" };
  try {
    return { state: "ok", datum: decodeTitleDatum(output.inlineDatum) };
  } catch (error) {
    if (error instanceof DatumError) return { state: "unreadable" };
    throw error;
  }
}

/** How many of the token the transaction made (1), burned (-1) or neither (0). */
function mintedOf(tx: TxInfo, token: Token): bigint | null {
  let total = 0n;
  for (const asset of tx.minted) {
    if (!isToken(asset, token)) continue;
    if (!/^-?\d{1,30}$/.test(asset.quantity)) return null;
    total += BigInt(asset.quantity);
  }
  return total;
}

function change(before: TitleDatum, after: TitleDatum): TitleEventKind {
  const sameHolder = before.holder === after.holder;
  const from = before.status;
  const to = after.status;

  if (from.kind === "Active") {
    if (to.kind === "Active") return sameHolder ? "unrecognised" : "transferred";
    return to.kind === "Pledged" ? "pledged" : "listed";
  }
  if (from.kind === "Pledged") {
    if (to.kind === "Active") return sameHolder ? "pledge-released" : "enforced";
    return to.kind === "Listed" ? "listed" : "unrecognised";
  }
  // The title was listed for sale.
  if (to.kind === "Listed") return "unrecognised";
  if (sameHolder) return "listing-cancelled";
  if (to.kind !== "Active" || after.holder !== from.terms.buyer) return "unrecognised";
  return from.terms.settlement.kind === "AtomicSwap" ? "sold-atomic-swap" : "sold-bank-confirmed";
}

/** What one transaction did to the title. */
export function deriveEvent(tx: TxInfo, token: Token): TitleEvent {
  const before = side(tx.inputs, token);
  const after = side(tx.outputs, token);
  const minted = mintedOf(tx, token);

  let kind: TitleEventKind = "unrecognised";
  if (minted === 1n) {
    if (before.state === "absent" && after.state === "ok" && after.datum.status.kind === "Active")
      kind = "issued";
  } else if (minted === -1n) {
    if (before.state === "ok" && before.datum.status.kind === "Active" && after.state === "absent")
      kind = "surrendered";
  } else if (minted === 0n && before.state === "ok" && after.state === "ok") {
    kind = change(before.datum, after.datum);
  }

  return {
    txHash: tx.txHash,
    blockHeight: tx.blockHeight,
    time: tx.time * 1000,
    kind,
    holderAfter: after.state === "ok" ? after.datum.holder : null,
  };
}

/** How many transactions are read, and shown, at a time. */
export const HISTORY_PAGE = 10;

export type HistoryIndex =
  | { state: "not-deployed" }
  /** Every transaction that touched the title's token, newest first. */
  | { state: "ok"; txs: AssetTx[]; readAt: number };

function tokenOf(titleId: string, deployments: PublicDeployments): Token | null {
  if (!TITLE_ID.test(titleId)) throw new Error("a title's history needs a 64-character hexadecimal title ID");
  const { title } = deployments;
  return title ? { policyId: title.policyId, assetName: titleId, address: title.address } : null;
}

/** Which transactions touched the title. One chain request. */
export async function readHistoryIndex(
  titleId: string,
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
): Promise<HistoryIndex> {
  const token = tokenOf(titleId, deployments);
  if (!token) return { state: "not-deployed" };
  const { data, readAt } = await assetTxs(token.policyId, token.assetName, signal);
  return { state: "ok", txs: data, readAt };
}

/** The events of up to one page of transactions, newest first. One chain request. */
export async function readEvents(
  titleId: string,
  txs: readonly AssetTx[],
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
): Promise<TitleEvent[]> {
  const token = tokenOf(titleId, deployments);
  if (!token || txs.length === 0) return [];
  if (txs.length > HISTORY_PAGE) throw new Error(`readEvents takes at most ${HISTORY_PAGE} transactions`);

  const { data } = await txInfo(
    txs.map((tx) => tx.txHash),
    signal,
  );
  const asked = new Set(txs.map((tx) => tx.txHash));
  const answered = data.filter((tx) => asked.has(tx.txHash));
  // A transaction left out of the answer would be a gap in the history, so the page fails instead.
  if (new Set(answered.map((tx) => tx.txHash)).size !== asked.size)
    throw new ChainError("bad-response", "the chain answer left out a transaction");

  return answered
    .sort((a, b) => b.blockHeight - a.blockHeight || b.blockIndex - a.blockIndex)
    .map((tx) => deriveEvent(tx, token));
}
