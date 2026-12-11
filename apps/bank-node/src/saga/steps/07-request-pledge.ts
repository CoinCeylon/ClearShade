/*
 * Step 7, request the Pledge (DESIGN §7.1 step 7). Claim-and-pledge loans only (#65).
 *
 * The bank asks the platform to build the Pledge transaction. What it sends is public by
 * design: the loan's one-time key hash, the claim commitment (which opens only with the nonce
 * the bank keeps), the report hash and the enforcement date. No amount, no client, no terms.
 * The transaction that comes back is not trusted: step 8 decides whether it is signed.
 */
import { hex } from "@clearshade/shared";

import { PlatformProblem } from "../../platform/client.js";
import { loadClaim } from "../cases.js";
import type { Step, Transition } from "../types.js";

export const requestPledge: Step = async (deps, saga): Promise<Transition> => {
  const { titleId, reportHash, enforceableAfter, oneTimeKey } = saga.data;
  const claim = await loadClaim(deps.db, saga);
  if (!titleId || !reportHash || !enforceableAfter || !oneTimeKey || !claim?.claimCommitment)
    return { to: "alert", reason: "pledge_facts_missing" };

  const attempt = (saga.data.pledge?.attempt ?? 0) + 1;
  let pending;
  try {
    pending = await deps.platform.requestPledgeTransaction(
      titleId,
      {
        lender: oneTimeKey.keyHash,
        claimCommitment: hex(claim.claimCommitment),
        reportHash,
        enforceableAfter: Number(enforceableAfter),
      },
      `${saga.id}:pledge:${attempt}`,
    );
  } catch (error) {
    // The platform answered, and said no (the title is no longer Active, say). No transaction
    // was signed, so the claim can be given up at once.
    if (error instanceof PlatformProblem)
      return {
        to: "step",
        step: 10,
        data: { refusal: { code: "pledge_request_refused" }, compensatingFrom: 7 },
        detail: { reason: "pledge_request_refused", status: error.status },
      };
    throw error;
  }
  if (!pending.cbor) return { to: "retry", reason: "platform:no_transaction" };

  return {
    to: "step",
    step: 8,
    data: { pledge: { attempt, platformTxId: pending.id, cbor: pending.cbor } },
    detail: { platformTx: pending.id },
  };
};
