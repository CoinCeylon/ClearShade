/*
 * Step 5, persist secrets first (DESIGN §7.1 step 5).
 *
 * Everything the bank will need to prove that a claim or a pledge is its own is made here and
 * committed to the bank's database BEFORE anything is sent to a chain: the claim secret, and
 * for a claim-and-pledge loan the nonce behind the claim commitment and the loan's one-time
 * key. A claim on the chain whose secret was lost in a crash could never be released.
 *
 * These rows are written through the pool, not in the runner's transaction, so they are
 * committed when this function returns. Run again, the step finds them and makes nothing new.
 */
import { claimCommitment } from "@clearshade/shared";
import { eq } from "drizzle-orm";

import { claims } from "../../db/schema.js";
import { loadCase, loadClaim, loadLoan, loadOneTimeKey, shipmentKeyOf } from "../cases.js";
import type { Step, Transition } from "../types.js";
import { declineAtPlatform } from "./03-already-financed.js";

export const persistSecrets: Step = async (deps, saga): Promise<Transition> => {
  const { carrierCode, expiresAt } = saga.data;
  if (carrierCode === undefined || expiresAt === undefined)
    return { to: "alert", reason: "case_was_not_approved" };
  const loan = await loadLoan(deps.db, saga);
  const pledged = loan.collateralMethod === "claim_and_pledge";

  // A one-time key only for a loan that pledges (#65). Allocation commits by itself, with the
  // loan's ID, so a second run finds the same key.
  let oneTimeKey = pledged ? await loadOneTimeKey(deps.db, loan.id) : null;
  if (pledged && oneTimeKey === null) oneTimeKey = await deps.keys.allocateOneTimeKey("pledge", loan.id);

  if ((await loadClaim(deps.db, saga)) === null) {
    const request = await loadCase(deps.db, saga);
    const key = shipmentKeyOf(deps, carrierCode, request.blNumber);
    const claimSecret = deps.random(32);
    const nonce = pledged ? deps.random(32) : null;
    deps.scrubber.addBytes(claimSecret);
    if (nonce) deps.scrubber.addBytes(nonce);

    const blockTime = await deps.midnight.reader.latestBlockTime();
    const inserted = await deps.db
      .insert(claims)
      .values({
        loanId: loan.id,
        key,
        claimSecret,
        nonce,
        claimCommitment: nonce ? claimCommitment(key, nonce) : null,
        expiresAt: BigInt(expiresAt),
        capAt: blockTime + (await deps.midnight.maxClaimLife()),
        status: "pending",
        createdAt: new Date(deps.clock()),
      })
      .onConflictDoNothing({ target: claims.key })
      .returning({ id: claims.id });
    if (inserted.length === 0) {
      // This bank already holds a claim row for this very shipment, under another loan.
      const other = await deps.db.select({ loanId: claims.loanId }).from(claims).where(eq(claims.key, key));
      if (other[0]?.loanId !== loan.id) {
        await declineAtPlatform(deps, saga, "already_financed");
        return { to: "refuse", code: "already_financed" };
      }
    }
  }

  return {
    to: "step",
    step: 6,
    data: oneTimeKey ? { oneTimeKey } : {},
    detail: { secretsStored: true },
  };
};
