import { describe, expect, it } from "vitest";

import { SagaSchema, type Saga } from "../src/api/financing";
import { sagaSummary, sagaToSteps } from "../src/financing/saga-steps";

import { HASH, SAGA } from "./helpers";

const saga = (change: Partial<Saga> = {}): Saga => SagaSchema.parse({ ...SAGA, ...change });
const statuses = (value: Saga) => sagaToSteps(value).map((step) => `${step.id}:${step.status}`);

const PLEDGE = ["checks", "approval", "secrets", "claim", "pledge_checked", "pledge_confirmed", "disbursed"];
/** The first `done` steps done, then one current, then the rest not started. */
const running = (order: string[], done: number) =>
  order.map((id, index) => `${id}:${index < done ? "done" : index === done ? "current" : "upcoming"}`);

describe("sagaToSteps, for a loan with a pledge", () => {
  it.each([
    [1, 0],
    [2, 0],
    [3, 0],
    [4, 1],
    [5, 2],
    [6, 3],
    [7, 4],
    [8, 4],
    [9, 5],
    [11, 6],
  ])("puts step %i of the design at the right place", (step, done) => {
    expect(statuses(saga({ step }))).toEqual(running(PLEDGE, done));
  });

  it("names the seven steps in the officer's words", () => {
    expect(sagaToSteps(saga()).map((step) => step.label)).toEqual([
      "Independent checks",
      "Officer approval",
      "Keys and claim secret stored",
      "Midnight claim registered",
      "Pledge transaction checked",
      "Pledge confirmed on Cardano",
      "Loan disbursed",
    ]);
  });

  it("links the claim on Midnight once it is registered, and not before", () => {
    const before = sagaToSteps(saga({ step: 5, claimTxHash: HASH("1") }));
    expect(before.find((step) => step.id === "claim")?.tx).toBeUndefined();

    const after = sagaToSteps(saga({ step: 7, claimTxHash: HASH("1") }));
    expect(after.find((step) => step.id === "claim")?.tx).toEqual({ chain: "midnight", hash: HASH("1") });
  });

  it("counts confirmations while the pledge is being confirmed, with its link on Cardano", () => {
    const steps = sagaToSteps(
      saga({
        step: 9,
        claimTxHash: HASH("1"),
        pledge: { status: "submitted", txHash: HASH("2"), confirmations: { have: 2, need: 3 } },
      }),
    );
    const pledge = steps.find((step) => step.id === "pledge_confirmed");
    expect(pledge).toMatchObject({ status: "current", note: "2 of 3 confirmations" });
    expect(pledge?.tx).toEqual({ chain: "cardano", hash: HASH("2") });
  });

  it("marks every step done when the loan is disbursed", () => {
    const done = saga({
      state: "completed",
      step: 11,
      loanId: "loan-1",
      claimTxHash: HASH("1"),
      pledge: { status: "confirmed", txHash: HASH("2"), confirmations: { have: 3, need: 3 } },
    });
    expect(statuses(done)).toEqual(PLEDGE.map((id) => `${id}:done`));
    expect(sagaSummary(done)).toEqual({
      tone: "ok",
      text: "Loan disbursed. The claim is registered on Midnight and the title is pledged on Cardano.",
    });
  });

  it("replaces the last steps with the compensation, and links the release of the claim", () => {
    const undone = saga({
      state: "compensated",
      step: 10,
      claimTxHash: HASH("1"),
      pledge: { status: "expired", txHash: HASH("2") },
      releaseTxHash: HASH("3"),
    });
    const steps = sagaToSteps(undone);
    expect(steps.map((step) => `${step.id}:${step.status}`)).toEqual([
      "checks:done",
      "approval:done",
      "secrets:done",
      "claim:done",
      "compensation:failed",
    ]);
    expect(steps.at(-1)).toMatchObject({
      label: "The pledge did not happen. Claim released so the shipment is not blocked.",
      tx: { chain: "midnight", hash: HASH("3") },
    });
    expect(sagaSummary(undone).tone).toBe("refused");
  });

  it("says so when the release of the claim is not confirmed yet", () => {
    const steps = sagaToSteps(saga({ state: "compensated", step: 10, claimTxHash: HASH("1") }));
    expect(steps.at(-1)).toMatchObject({
      id: "compensation",
      note: "The release of the claim is not confirmed yet. Your node keeps trying.",
    });
    expect(steps.at(-1)?.tx).toBeUndefined();
  });

  it("stops at the claim when another bank registered first", () => {
    const refused = sagaToSteps(saga({ state: "refused", step: 6 }));
    expect(refused.map((step) => step.status)).toEqual([
      "done",
      "done",
      "done",
      "failed",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    expect(refused[3]?.note).toBe(
      "Another member bank registered a claim on this shipment first. Nothing was lent.",
    );
  });

  it("stops at the checks when they did not pass", () => {
    const refused = sagaToSteps(saga({ state: "refused", step: 2 }));
    expect(refused[0]).toMatchObject({
      status: "failed",
      note: "The checks did not pass. Nothing was registered.",
    });
  });

  it("shows where the node stopped when it needs its operator", () => {
    const stuck = sagaToSteps(saga({ state: "needs_attention", step: 10, claimTxHash: HASH("1") }));
    expect(stuck.find((step) => step.status === "failed")).toMatchObject({
      id: "pledge_confirmed",
      note: "Your node stopped here and needs its operator. Nothing further was sent.",
    });
  });

  it("reads a saga rebuilt after a restart like any other", () => {
    const recovered = saga({ step: 9, recovered: true, claimTxHash: HASH("1") });
    expect(statuses(recovered)).toEqual(running(PLEDGE, 5));
  });
});

describe("sagaToSteps, for a claim-only loan", () => {
  const CLAIM_ONLY = ["checks", "approval", "secrets", "claim", "disbursed"];
  const claimOnly = (change: Partial<Saga> = {}) => saga({ collateral: "claim_only", ...change });

  it("has no Cardano steps", () => {
    expect(sagaToSteps(claimOnly()).map((step) => step.label)).toEqual([
      "Independent checks",
      "Officer approval",
      "Claim secret stored",
      "Midnight claim registered",
      "Loan disbursed",
    ]);
  });

  it.each([
    [5, 2],
    [6, 3],
    // A claim-only loan has no steps 7 to 10. A node that reports one is past the claim, no more.
    [7, 4],
    [9, 4],
    [11, 4],
  ])("puts step %i at the right place", (step, done) => {
    expect(statuses(claimOnly({ step }))).toEqual(running(CLAIM_ONLY, done));
  });

  it("says the title is not locked when the loan is disbursed", () => {
    const done = claimOnly({ state: "completed", step: 11, claimTxHash: HASH("1") });
    expect(statuses(done)).toEqual(CLAIM_ONLY.map((id) => `${id}:done`));
    expect(sagaSummary(done).text).toBe(
      "Loan disbursed. The claim is registered on Midnight. The title is not locked.",
    );
  });
});
