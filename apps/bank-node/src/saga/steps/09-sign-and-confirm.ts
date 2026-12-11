/*
 * Step 9, sign and confirm (DESIGN §7.1 step 9). Claim-and-pledge loans only.
 *
 * The transaction's ID and upper bound are already in the saga (step 8 wrote them). Here the
 * one-time key signs, the witness goes to the platform, and the bank watches the chain itself,
 * never the platform, until the transaction has 3 confirmations.
 *
 * The witness is sent, and sent again after a failure, only while the chain's tip is inside
 * the transaction's window. Once the tip is past the bound and the transaction is not on the
 * chain, the saga turns to compensation.
 */
import { decodeTx } from "../../chain/tx-decode.js";
import { PlatformProblem } from "../../platform/client.js";
import { CONFIRMATIONS_NEEDED, type Saga, type SagaDeps, type Step, type Transition } from "../types.js";

const POLL_SECONDS = 15;

/**
 * What the chain says about the saga's signed transaction: confirmed (go on to disbursement),
 * seen but young, or absent. Used by the step and by crash recovery; it sends nothing.
 */
export async function pledgeOnChain(
  deps: Pick<SagaDeps, "chain" | "cardano">,
  saga: Saga,
): Promise<Transition | null> {
  const current = saga.data.signed?.at(-1);
  if (current === undefined) return { to: "alert", reason: "no_signed_transaction" };
  const confirmations = await deps.chain.confirmations(current.txHash);
  if (confirmations === null) return null;
  if (confirmations < CONFIRMATIONS_NEEDED)
    return { to: "wait", seconds: POLL_SECONDS, data: { confirmations }, detail: { confirmations } };
  const explorerUrl = deps.cardano?.explorerTxUrl.replace("{hash}", current.txHash) ?? "";
  return {
    to: "step",
    step: 11,
    data: { pledgeTx: { txHash: current.txHash, explorerUrl }, confirmations },
    detail: { pledge: "confirmed", cardanoTx: current.txHash, explorerUrl, confirmations },
  };
}

export const signAndConfirm: Step = async (deps, saga): Promise<Transition> => {
  const seen = await pledgeOnChain(deps, saga);
  if (seen !== null) {
    if (seen.to === "step" && seen.step === 11)
      deps.log.info(
        {
          sagaId: saga.id,
          cardanoTx: seen.data?.pledgeTx?.txHash,
          explorerUrl: seen.data?.pledgeTx?.explorerUrl,
        },
        "pledge confirmed on Cardano",
      );
    return seen;
  }

  const current = saga.data.signed?.at(-1);
  const { pledge: built, oneTimeKey } = saga.data;
  if (!current || !built || !oneTimeKey) return { to: "alert", reason: "pledge_facts_missing" };

  // Not on the chain. Is its window still open? The chain's tip decides, never the local clock.
  const tip = await deps.chain.tipSlot();
  if (tip >= current.ttlSlot)
    return {
      to: "step",
      step: 10,
      data: { refusal: { code: "pledge_not_confirmed" }, compensatingFrom: 9 },
      detail: { reason: "window_passed_without_the_pledge" },
    };

  if (saga.data.witnessSent !== true) {
    // The bytes that are signed are the bytes the policy accepted.
    if (decodeTx(built.cbor).txHash !== current.txHash)
      return { to: "alert", reason: "stored_transaction_changed" };
    const witness = await deps.keys.signWithOneTimeKey(oneTimeKey.accountIndex, built.cbor, {
      actor: "system",
    });
    try {
      await deps.platform.postWitness(current.platformTxId, witness, `${saga.id}:witness:${built.attempt}`);
    } catch (error) {
      // The platform refused the witness (it may have dropped the transaction). Keep watching
      // the chain: only the chain says whether the pledge happened.
      if (!(error instanceof PlatformProblem)) throw error;
      return {
        to: "wait",
        seconds: POLL_SECONDS,
        detail: { witness: "refused_by_platform", status: error.status },
      };
    }
    return { to: "wait", seconds: POLL_SECONDS, data: { witnessSent: true }, detail: { witness: "sent" } };
  }
  return { to: "wait", seconds: POLL_SECONDS };
};
