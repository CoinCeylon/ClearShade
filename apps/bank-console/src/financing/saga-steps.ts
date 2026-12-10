import type { Saga } from "../api/financing";

/*
 * Turns a saga, as the node reports it, into the steps an officer reads.
 *
 * The node counts the eleven steps of DESIGN §7.1. The officer sees seven for a loan with a
 * pledge and five for a claim-only loan, which never touches Cardano. A pure function, so every
 * state can be tested without a screen.
 */

export type SagaStepId =
  | "checks"
  | "approval"
  | "secrets"
  | "claim"
  | "pledge_checked"
  | "pledge_confirmed"
  | "disbursed"
  | "compensation";

export type SagaStepStatus = "done" | "current" | "upcoming" | "failed";

export type SagaStep = {
  id: SagaStepId;
  label: string;
  status: SagaStepStatus;
  /** One sentence under the label, when there is something to say. */
  note?: string;
  /** The transaction this step made, for an explorer link. */
  tx?: { chain: "cardano" | "midnight"; hash: string };
};

const WITH_PLEDGE = [
  "checks",
  "approval",
  "secrets",
  "claim",
  "pledge_checked",
  "pledge_confirmed",
  "disbursed",
] as const;
const CLAIM_ONLY = ["checks", "approval", "secrets", "claim", "disbursed"] as const;

/** The visible step that a step number of §7.1 belongs to. Step 10 (compensation) has no place of its own. */
function visibleStep(step: number, pledged: boolean): SagaStepId {
  if (step <= 3) return "checks";
  if (step === 4) return "approval";
  if (step === 5) return "secrets";
  if (step === 6) return "claim";
  if (!pledged) return "disbursed";
  if (step <= 8) return "pledge_checked";
  if (step <= 10) return "pledge_confirmed";
  return "disbursed";
}

function label(id: SagaStepId, pledged: boolean): string {
  switch (id) {
    case "checks":
      return "Independent checks";
    case "approval":
      return "Officer approval";
    case "secrets":
      return pledged ? "Keys and claim secret stored" : "Claim secret stored";
    case "claim":
      return "Midnight claim registered";
    case "pledge_checked":
      return "Pledge transaction checked";
    case "pledge_confirmed":
      return "Pledge confirmed on Cardano";
    case "disbursed":
      return "Loan disbursed";
    case "compensation":
      return "The pledge did not happen. Claim released so the shipment is not blocked.";
  }
}

/** Why a refused saga stopped, by the step it stopped at. */
function refusal(id: SagaStepId): string {
  if (id === "claim")
    return "Another member bank registered a claim on this shipment first. Nothing was lent.";
  if (id === "checks") return "The checks did not pass. Nothing was registered.";
  return "Your node refused to go on. Nothing further was sent.";
}

export function sagaToSteps(saga: Saga): SagaStep[] {
  const pledged = saga.collateral === "claim_and_pledge";
  const order: readonly SagaStepId[] = pledged ? WITH_PLEDGE : CLAIM_ONLY;
  const at = order.indexOf(visibleStep(saga.step, pledged));

  const steps = order.map((id, index): SagaStep => {
    let status: SagaStepStatus;
    if (saga.state === "completed") status = "done";
    else if (index < at) status = "done";
    else if (index > at) status = "upcoming";
    else status = saga.state === "running" ? "current" : "failed";

    const step: SagaStep = { id, label: label(id, pledged), status };

    // A link only for a step that happened: a hash on a step still ahead would be a promise.
    if (id === "claim" && saga.claimTxHash && status !== "upcoming")
      step.tx = { chain: "midnight", hash: saga.claimTxHash };
    if (id === "pledge_confirmed" && saga.pledge?.txHash && status !== "upcoming")
      step.tx = { chain: "cardano", hash: saga.pledge.txHash };

    if (id === "pledge_confirmed" && status === "current" && saga.pledge?.confirmations) {
      const { have, need } = saga.pledge.confirmations;
      step.note = `${have} of ${need} confirmations`;
    }
    if (status === "failed" && saga.state === "refused") step.note = refusal(id);
    if (status === "failed" && saga.state === "needs_attention")
      step.note = "Your node stopped here and needs its operator. Nothing further was sent.";
    return step;
  });

  if (saga.state !== "compensated") return steps;

  // The claim was registered and then released: everything up to the claim happened, and the
  // steps after it are replaced by the one that undid it.
  const kept = steps
    .slice(0, order.indexOf("claim") + 1)
    .map((step): SagaStep => ({ ...step, status: "done" }));
  const undone: SagaStep = { id: "compensation", label: label("compensation", pledged), status: "failed" };
  if (saga.releaseTxHash) undone.tx = { chain: "midnight", hash: saga.releaseTxHash };
  else undone.note = "The release of the claim is not confirmed yet. Your node keeps trying.";
  return [...kept, undone];
}

/** One sentence for the whole saga, shown above the steps. */
export function sagaSummary(saga: Saga): { tone: "neutral" | "ok" | "refused"; text: string } {
  const pledged = saga.collateral === "claim_and_pledge";
  switch (saga.state) {
    case "running":
      return {
        tone: "neutral",
        text: "Your node is working through the steps. This page keeps up by itself.",
      };
    case "completed":
      return {
        tone: "ok",
        text: pledged
          ? "Loan disbursed. The claim is registered on Midnight and the title is pledged on Cardano."
          : "Loan disbursed. The claim is registered on Midnight. The title is not locked.",
      };
    case "refused":
      return { tone: "refused", text: "This loan was not made." };
    case "compensated":
      return { tone: "refused", text: "This loan was not made, and your node undid its claim." };
    case "needs_attention":
      return { tone: "refused", text: "Your node stopped and needs its operator." };
  }
}
