/*
 * Step 8, the signing policy (DESIGN §7.1 step 8). Claim-and-pledge loans only.
 *
 * The transaction the platform built is checked against what the bank approved and what the
 * chain shows now (policy/signing-policy.ts). If it passes, the transaction's ID and its upper
 * bound are written to the saga BEFORE anything is signed or sent: from then on the saga knows
 * a transaction of its own may land, and will not give up its claim until the chain says it
 * cannot. If it does not pass, the reasons are recorded and the saga turns to compensation.
 */
import type { Pledge } from "@clearshade/cardano/codecs";
import { hex } from "@clearshade/shared";

import { refKey, type ChainUtxo } from "../../chain/reader.js";
import { decodeTx, TxDecodeError } from "../../chain/tx-decode.js";
import { checkPledgeTx } from "../../policy/signing-policy.js";
import { loadClaim } from "../cases.js";
import type { SagaData, Step, Transition } from "../types.js";

const toCompensation = (reasons: string[], data: Partial<SagaData> = {}): Transition => ({
  to: "step",
  step: 10,
  data: { ...data, refusal: { code: "signing_policy", reasons }, compensatingFrom: 8 },
  // The reasons are in the event, for the console's stepper.
  detail: { refused: "signing_policy", reasons },
});

export const checkPledge: Step = async (deps, saga): Promise<Transition> => {
  const { cardano } = deps;
  const { titleId, title: verified, pledge: built, reportHash, enforceableAfter, oneTimeKey } = saga.data;
  const claim = await loadClaim(deps.db, saga);
  if (
    !cardano ||
    !titleId ||
    !verified ||
    !built ||
    !reportHash ||
    !enforceableAfter ||
    !oneTimeKey ||
    !claim?.claimCommitment
  )
    return { to: "alert", reason: "pledge_facts_missing" };

  // The title as the chain shows it now. It must be the title that was verified at step 2.
  const title = await deps.chain.titleByToken(titleId);
  if (title === null) return toCompensation(["title_gone"]);
  if (title.datumCbor !== verified.datumCbor) return toCompensation(["title_changed_since_verification"]);

  // Every input of the transaction as the chain shows it. One that is spent or unknown is left
  // out, and the policy refuses it.
  let refs;
  try {
    const tx = decodeTx(built.cbor);
    refs = [...tx.inputs, ...tx.collateral];
  } catch (error) {
    if (!(error instanceof TxDecodeError)) throw error;
    return toCompensation(["undecodable"]);
  }
  const resolved = new Map<string, ChainUtxo>();
  for (const output of await deps.chain.outputs(refs))
    if (!output.spent) resolved.set(refKey(output.ref), output);
  const registry = await deps.chain.registry();

  const pledge: Pledge = {
    lender: oneTimeKey.keyHash,
    claimCommitment: hex(claim.claimCommitment),
    reportHash,
    enforceableAfter: BigInt(enforceableAfter),
  };
  const verdict = checkPledgeTx(built.cbor, {
    nowMs: deps.clock(),
    slotConfig: cardano.slotConfig,
    title,
    titleUnit: cardano.titlePolicyId + titleId,
    pledge,
    feeSponsorAddress: cardano.feeSponsorAddress,
    resolved,
    allowedReferenceInputs: [cardano.titleScriptRef, registry.ref],
  });
  if (!verdict.ok) return toCompensation(verdict.reasons.map((reason) => reason.code));

  return {
    to: "step",
    step: 9,
    data: {
      signed: [
        ...(saga.data.signed ?? []),
        {
          txHash: verdict.txHash,
          ttlSlot: verdict.ttlSlot,
          platformTxId: built.platformTxId,
          titleRef: title.ref,
        },
      ],
      witnessSent: false,
    },
    detail: { policy: "accepted", cardanoTx: verdict.txHash, ttlSlot: verdict.ttlSlot },
  };
};
