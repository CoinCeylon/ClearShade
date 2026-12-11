/*
 * The release guard (#31; DESIGN §9): the one place in a bank node that releases a Midnight
 * claim. Nothing else holds `releaseClaim`.
 *
 * A claim is what stops a second bank from financing the same shipment. Releasing it while the
 * title is still pledged to this loan would leave a live pledge without a live claim, so the
 * guard looks at Cardano first and refuses when:
 *
 *   - a Pledge transaction this loan signed can still land (its window has not passed on the
 *     chain), or
 *   - the title is Pledged, or Listed with a pledge, to this claim's one-time key.
 *
 * A claim that never had a pledge (a claim-only loan, #65) has no one-time key and nothing on
 * Cardano to wait for: it is released when the bank says the loan is closed.
 *
 * There is no bypass. "compensation" is a reason with one more condition, not fewer: none of
 * the signed transactions may be on the chain.
 */
import type { FinancingRegistryClient, MidnightTx } from "@clearshade/midnight/registry";

import type { ChainReader } from "../chain/reader.js";
import { compensationAllowed, COMPENSATION_MARGIN_SLOTS } from "../saga/compensation.js";
import type { SignedTx } from "../saga/types.js";

export type ClaimToRelease = {
  key: Uint8Array;
  claimSecret: Uint8Array;
  /** The title this loan pledged, or meant to. Null for a shipment with no title. */
  titleId: string | null;
  /** The loan's one-time key hash. Null for a claim-only loan: it never had a pledge. */
  oneTimeKeyHash: string | null;
  /** Every Pledge transaction this loan decided to sign. */
  signed: readonly SignedTx[];
};

export type ReleaseReason =
  /** The loan is over: repaid, or closed in the bank's own system. */
  | "loan_closed"
  /** The pledge did not happen and cannot happen any more (saga step 10). */
  | "compensation";

export type ReleaseRefusal =
  "pledge_can_still_land" | "pledge_landed" | "still_pledged" | "title_output_unknown";

export class ReleaseRefused extends Error {
  readonly code: ReleaseRefusal;
  constructor(code: ReleaseRefusal) {
    super(`the claim is not released: ${code}`);
    this.name = "ReleaseRefused";
    this.code = code;
  }
}

export interface ReleaseGuard {
  /** Releases the claim, or throws `ReleaseRefused`. */
  release(claim: ClaimToRelease, reason: ReleaseReason): Promise<MidnightTx>;
}

export function createReleaseGuard(deps: {
  chain: ChainReader;
  /** The bank's registry client. Throws until the wallet is synced. */
  registry: () => Pick<FinancingRegistryClient, "releaseClaim">;
}): ReleaseGuard {
  const { chain } = deps;

  return {
    async release(claim, reason) {
      if (reason === "compensation") {
        const verdict = await compensationAllowed(chain, claim.signed);
        if (!verdict.allowed)
          throw new ReleaseRefused(
            verdict.reason === "inside_window" ? "pledge_can_still_land" : verdict.reason,
          );
      } else {
        // The loan is closing. A transaction that never landed must be past its window; one
        // that landed is judged by the title below.
        for (const tx of claim.signed) {
          const tip = await chain.tipSlot();
          if (
            (await chain.confirmations(tx.txHash)) === null &&
            tip <= tx.ttlSlot + COMPENSATION_MARGIN_SLOTS
          )
            throw new ReleaseRefused("pledge_can_still_land");
        }
      }

      // Whatever the reason: while the title is pledged to this loan's key, the claim stays.
      if (claim.oneTimeKeyHash !== null && claim.titleId !== null) {
        const title = await chain.titleByToken(claim.titleId);
        const status = title?.datum.status;
        const pledge =
          status?.kind === "Pledged" ? status.pledge : status?.kind === "Listed" ? status.pledge : null;
        if (pledge?.lender === claim.oneTimeKeyHash) throw new ReleaseRefused("still_pledged");
      }

      return deps.registry().releaseClaim({ key: claim.key, claimSecret: claim.claimSecret });
    },
  };
}
