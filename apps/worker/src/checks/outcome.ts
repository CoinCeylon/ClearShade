import type { DocumentReadStatus } from "@clearshade/shared";

import type { Verdict } from "./rules/types.js";

/**
 * The outcome of a check (issue #42, step 3). It comes only from the rule results and from how each
 * document read: no text from a document or a model is an input here.
 *
 *  - `fail` if any rule fails;
 *  - otherwise `needs_review` if any rule needs review, or any document needs a person;
 *  - otherwise `pass`.
 *
 * Refuses an empty rule list: no rules is not a pass.
 */
export function decideOutcome(
  rules: readonly { result: Verdict }[],
  documentStatuses: readonly DocumentReadStatus[],
): Verdict {
  if (rules.length === 0) throw new RangeError("decideOutcome: no rule results");
  if (rules.some((rule) => rule.result === "fail")) return "fail";
  if (rules.some((rule) => rule.result !== "pass")) return "needs_review";
  if (documentStatuses.some((status) => status !== "extracted")) return "needs_review";
  return "pass";
}
