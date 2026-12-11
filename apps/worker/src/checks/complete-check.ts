/**
 * The rules-and-report step of the `ai-check` job (issue #42). The extraction job (#41) calls this once
 * the documents are read and grounded. No model is called here.
 */
import { CompletedCheck } from "@clearshade/shared";

import type { CheckerKey } from "./checker-key.js";
import { buildReport, signReport } from "./report.js";
import type { TitleFacts } from "./rules/index.js";
import type { SanctionsList } from "./sanctions/match.js";
import { CheckAlreadyCompleted, CheckNotFound, type CheckCompletedEvent, type CheckStore } from "./store.js";

/** The check has no extraction to decide on (still queued or extracting, or it failed). */
export class CheckNotReady extends Error {
  override readonly name = "CheckNotReady";
  constructor(id: string, status: string) {
    super(`check ${id} is ${status}: there is no extraction to apply the rules to`);
  }
}

export type CompleteCheckDeps = {
  store: CheckStore;
  /** The checker key, from configuration (`loadCheckerKey`). */
  key: CheckerKey;
  /** The clock. Read once per check. */
  now: () => Date;
  /** The sanctions snapshot from configuration (`sanctionsListFromEnv`), or null when none is configured. */
  sanctions: SanctionsList | null;
};

export function checkCompletedEvent(check: CompletedCheck): CheckCompletedEvent {
  return {
    audienceOrgId: check.requestedByOrganisationId,
    type: "check.completed",
    titleId: check.titleId,
    subjectId: check.id,
    data: { checkId: check.id, titleId: check.titleId, outcome: check.outcome },
  };
}

/**
 * Applies the rules to a check's extraction, signs the report, stores it as `completed` and tells the
 * exporter with `check.completed`.
 *
 * Safe to run again after a retry: a check that already has a report is returned as it is, never signed
 * a second time.
 */
export async function completeCheck(
  deps: CompleteCheckDeps,
  input: { checkId: string; title: TitleFacts },
): Promise<CompletedCheck> {
  const record = await deps.store.get(input.checkId);
  if (record === undefined) throw new CheckNotFound(input.checkId);
  if (record.status === "completed") return record;
  if ((record.status !== "extracted" && record.status !== "needs_review") || record.extraction === null)
    throw new CheckNotReady(record.id, record.status);

  const report = buildReport({
    titleId: record.titleId,
    extraction: record.extraction,
    title: input.title,
    now: deps.now(),
    sanctions: deps.sanctions,
  });
  const signed = signReport(report, deps.key);
  const completed = CompletedCheck.parse({
    id: record.id,
    titleId: record.titleId,
    requestedByOrganisationId: record.requestedByOrganisationId,
    createdAt: record.createdAt,
    status: "completed",
    extraction: record.extraction,
    outcome: report.outcome,
    reportCanonical: signed.canonical,
    reportHash: signed.reportHash,
    signature: signed.signature,
    publicKey: signed.publicKey,
    rulesetVersion: report.rulesetVersion,
    model: report.model,
    completedAt: report.createdAt,
  });

  try {
    await deps.store.complete(completed, checkCompletedEvent(completed));
  } catch (error) {
    // Another run of the same job got there first: its report is the check's report.
    if (error instanceof CheckAlreadyCompleted) {
      const stored = await deps.store.get(record.id);
      if (stored?.status === "completed") return stored;
    }
    throw error;
  }
  return completed;
}
