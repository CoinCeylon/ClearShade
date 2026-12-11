/*
 * The `tx-submit` job (DESIGN §8.5, issue #32): hands every signed transaction to a node.
 *
 * The platform's transaction service decides what is submitted (`submitTransaction` of
 * @clearshade/api/transactions): the stored body with the stored witnesses, never anything a
 * caller sent. A node's refusal is final and is kept in the node's own words; a provider that is
 * down leaves the transaction for the next run, for as long as its validity window is open; past
 * the window it is marked expired. The confirmation tracker then follows what was submitted.
 *
 * It runs every few seconds and takes what is waiting, so nothing has to be handed over between
 * the API's process and this one, and a transaction signed while the worker was down is picked up
 * when it starts.
 */
import type { Db } from "@clearshade/api/db";
import { signedTransactionIds, submitTransaction, type SubmitOutcome } from "@clearshade/api/transactions";

import type { Log } from "../runtime/logger.js";

/** A node, as far as submitting needs it. The real one is the chain provider of @clearshade/cardano. */
export type Submitter = {
  submitTx(txCbor: string): Promise<string>;
  tipSlot(): Promise<number>;
  /** Whether a failed submission was the provider being down, and not the node's refusal. */
  isOutage(error: unknown): boolean;
};

export type SubmitJobDeps = { db: Db; submitter: Submitter; log: Log; now?: () => Date };

export type SubmitReport = Record<SubmitOutcome, number>;

export async function runSubmit(deps: SubmitJobDeps): Promise<SubmitReport> {
  const report: SubmitReport = { submitted: 0, failed: 0, expired: 0, retry: 0, "not-signed": 0 };
  for (const id of await signedTransactionIds(deps.db)) {
    const outcome = await submitTransaction(
      {
        db: deps.db,
        submitTx: (txCbor) => deps.submitter.submitTx(txCbor),
        tipSlot: () => deps.submitter.tipSlot(),
        isOutage: (error) => deps.submitter.isOutage(error),
        now: deps.now ?? (() => new Date()),
      },
      id,
    );
    report[outcome] += 1;
    if (outcome !== "retry" && outcome !== "not-signed")
      deps.log.info({ transactionId: id, outcome }, "transaction handed to the node");
  }
  return report;
}
