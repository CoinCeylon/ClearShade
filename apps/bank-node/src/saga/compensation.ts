/*
 * When may a claim be given up because its pledge did not happen? (#31, saga step 10; T21)
 *
 * The rule the whole product rests on: a live pledge always has a live claim. The claim is
 * registered first and the pledge follows, so the dangerous moment is giving the claim up while
 * a signed Pledge transaction can still land. For every transaction this saga decided to sign:
 *
 *   1. the chain's tip is past the transaction's upper bound, by a margin: no block can
 *      include it any more. The tip's slot is the chain's, never the local clock: a fast clock
 *      would release a claim while the pledge can still land;
 *   2. the transaction is not on the chain;
 *   3. the chain shows the title output it would have spent, unspent or spent (by another
 *      transaction, since ours is not there).
 *
 * With no signed transaction the rule holds at once: nothing can land.
 */
import type { ChainReader } from "../chain/reader.js";
import type { SignedTx } from "./types.js";

/**
 * Slots the tip must be past the upper bound before a transaction counts as dead. A short fork
 * could hold the transaction in a block made just before the bound and still win; two minutes
 * of Preprod blocks on top make that fork lose. Stricter than the bare rule, never looser.
 */
export const COMPENSATION_MARGIN_SLOTS = 120;

export type CompensationVerdict =
  | { allowed: true }
  /** `inside_window`: wait and look again. The others: the pledge landed, or the chain is unclear. */
  | { allowed: false; reason: "inside_window" | "pledge_landed" | "title_output_unknown"; txHash: string };

export async function compensationAllowed(
  chain: ChainReader,
  signed: readonly SignedTx[],
): Promise<CompensationVerdict> {
  for (const tx of signed) {
    // The tip first: a transaction absent after this read, with the tip already past its bound,
    // can never appear later.
    const tip = await chain.tipSlot();
    if ((await chain.confirmations(tx.txHash)) !== null)
      return { allowed: false, reason: "pledge_landed", txHash: tx.txHash };
    if (tip <= tx.ttlSlot + COMPENSATION_MARGIN_SLOTS)
      return { allowed: false, reason: "inside_window", txHash: tx.txHash };
    const [output] = await chain.outputs([tx.titleRef]);
    if (output === undefined) return { allowed: false, reason: "title_output_unknown", txHash: tx.txHash };
  }
  return { allowed: true };
}
