/*
 * Step 6, registerClaim (DESIGN §7.1 step 6).
 *
 * The step looks at Midnight before it sends anything, so it is safe to run again after a crash
 * or an unknown outcome: a live claim made with this loan's secret is this loan's claim and the
 * step moves on; a live claim of anyone else means a rival registered in between, and the case
 * is refused; no live claim means the claim is sent (again).
 *
 * After the claim, a claim-only loan is disbursed (step 11); a claim-and-pledge loan goes on to
 * the pledge (step 7).
 */
import {
  ClaimExists,
  isActive,
  MidnightError,
  MidnightNetworkError,
  ProofServerUnavailable,
  StaleMembershipRoot,
  StaleRegisteredAt,
} from "@clearshade/midnight";
import { claimOwnedBy } from "@clearshade/midnight/registry";
import { eq } from "drizzle-orm";

import { claims, loans } from "../../db/schema.js";
import { MidnightNotReady } from "../../midnight/client.js";
import { loadClaim, type ClaimRow } from "../cases.js";
import type { Saga, SagaDeps, Step, Transition } from "../types.js";
import { declineAtPlatform } from "./03-already-financed.js";

const afterClaim = (saga: Saga): number => (saga.data.collateralMethod === "claim_only" ? 11 : 7);

async function markRegistered(
  deps: SagaDeps,
  claim: ClaimRow,
  tx: { txId: string } | null,
  registeredAt: bigint,
) {
  await deps.db
    .update(claims)
    .set({ status: "registered", registeredAt, ...(tx ? { midnightTxId: tx.txId } : {}) })
    .where(eq(claims.id, claim.id));
}

async function refuseAsFinanced(deps: SagaDeps, saga: Saga, claim: ClaimRow): Promise<Transition> {
  // The claim on the chain is someone else's: this loan's row was never registered.
  await deps.db.update(claims).set({ status: "released" }).where(eq(claims.id, claim.id));
  await deps.db
    .update(loans)
    .set({ status: "refused", updatedAt: new Date(deps.clock()) })
    .where(eq(loans.id, claim.loanId));
  await declineAtPlatform(deps, saga, "already_financed");
  return { to: "refuse", code: "already_financed", detail: { at: "register" } };
}

/**
 * What the chain says about this loan's claim: "ours" (it landed), "other" (a rival's live
 * claim) or "none". Used by the step and by crash recovery.
 */
export async function claimOnChain(
  deps: Pick<SagaDeps, "midnight" | "scrubber">,
  claim: ClaimRow,
): Promise<{ state: "ours" | "other" | "none"; blockTime: bigint; registeredAt?: bigint }> {
  deps.scrubber.addBytes(claim.claimSecret);
  deps.scrubber.addBytes(claim.key);
  const { claim: found, blockTime } = await deps.midnight.reader.checkShipment(claim.key);
  if (found === null || !isActive(found, blockTime)) return { state: "none", blockTime };
  return claimOwnedBy(found, claim.claimSecret)
    ? { state: "ours", blockTime, registeredAt: found.registeredAt }
    : { state: "other", blockTime };
}

export const registerClaim: Step = async (deps, saga): Promise<Transition> => {
  const claim = await loadClaim(deps.db, saga);
  if (claim === null) return { to: "step", step: 5, detail: { reason: "secrets_missing" } };

  const seen = await claimOnChain(deps, claim);
  if (seen.state === "other") return refuseAsFinanced(deps, saga, claim);
  if (seen.state === "ours") {
    await markRegistered(deps, claim, null, seen.registeredAt ?? seen.blockTime);
    return { to: "step", step: afterClaim(saga), detail: { claim: "found_on_chain" } };
  }

  try {
    const tx = await deps.midnight.registry().registerClaim({
      key: claim.key,
      registeredAt: seen.blockTime,
      expiresAt: claim.expiresAt,
      claimSecret: claim.claimSecret,
    });
    await markRegistered(deps, claim, tx, seen.blockTime);
    deps.log.info(
      { sagaId: saga.id, midnightTx: tx.txId, explorerUrl: tx.explorerUrl },
      "claim registered on Midnight",
    );
    return {
      to: "step",
      step: afterClaim(saga),
      data: { claimTx: { txId: tx.txId, explorerUrl: tx.explorerUrl, txHash: tx.txHash } },
      detail: { claim: "registered", midnightTx: tx.txId, explorerUrl: tx.explorerUrl },
    };
  } catch (error) {
    if (error instanceof ClaimExists) {
      // Its own earlier attempt, whose answer was lost: the claim is this loan's.
      if (error.ownedByCaller === true) {
        await markRegistered(deps, claim, null, seen.blockTime);
        return { to: "step", step: afterClaim(saga), detail: { claim: "found_on_chain" } };
      }
      return refuseAsFinanced(deps, saga, claim);
    }
    // Nothing was decided: the proof server or the network failed, the wallet is not synced, or
    // the chain moved under the call. The step runs again and looks at the chain first.
    if (
      error instanceof ProofServerUnavailable ||
      error instanceof MidnightNetworkError ||
      error instanceof StaleRegisteredAt ||
      error instanceof StaleMembershipRoot ||
      error instanceof MidnightNotReady
    )
      throw error;
    // The contract refused for a reason a retry cannot cure (not a member, expiry past the cap).
    if (error instanceof MidnightError) return { to: "alert", reason: `midnight:${error.code}` };
    throw error;
  }
};
