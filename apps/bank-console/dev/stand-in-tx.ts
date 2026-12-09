/*
 * The stand-in's Cardano transactions. Like its saga, each one is a clock: it is built, collects
 * its signatures, is sent, and is confirmed by the seconds that have passed. No chain is involved
 * and the hashes exist nowhere. TODO(#39): delete with the rest of this folder.
 */

export type StandInSigner = "importer_bank" | "holder" | "lender";

/** Milliseconds after the last signature: when the transaction is sent, and when it is confirmed. */
export const STAND_IN_TX_MS = { sent: 2_000, confirmed: 8_000 } as const;
const BLOCK_MS = 2_000;
const BLOCKS_NEEDED = 3;
const VALID_FOR_MS = 600_000;

export type StandInTx = {
  builtAt: number;
  hash: string;
  /** Who signs, and when. Undefined: not yet, and nobody knows when. */
  signers: { signer: StandInSigner; at: number | undefined }[];
};

/** When the last signature arrives, or never while one signer has not acted. */
export function signedAt(tx: StandInTx): number {
  return Math.max(...tx.signers.map(({ at }) => at ?? Number.POSITIVE_INFINITY));
}

/** When the transaction is confirmed: the moment its effect is on Cardano. */
export const confirmedAt = (tx: StandInTx): number => signedAt(tx) + STAND_IN_TX_MS.confirmed;

/** The transaction as the node reports it at a moment, in the shape of src/api/tx.ts. */
export function txAt(at: number, tx: StandInTx) {
  const signatures = tx.signers.map(({ signer, at: when }) => ({
    signer,
    done: when !== undefined && when <= at,
  }));
  const last = signedAt(tx);
  if (at < last)
    return {
      status: "built",
      txHash: null,
      signatures,
      validTo: new Date(tx.builtAt + VALID_FOR_MS).toISOString(),
    };
  if (at < last + STAND_IN_TX_MS.sent) return { status: "signed", txHash: tx.hash, signatures };
  if (at < last + STAND_IN_TX_MS.confirmed) {
    const have = Math.floor((at - last - STAND_IN_TX_MS.sent) / BLOCK_MS);
    return {
      status: "submitted",
      txHash: tx.hash,
      signatures,
      confirmations: { have, need: BLOCKS_NEEDED },
    };
  }
  return {
    status: "confirmed",
    txHash: tx.hash,
    signatures,
    confirmations: { have: BLOCKS_NEEDED, need: BLOCKS_NEEDED },
  };
}
