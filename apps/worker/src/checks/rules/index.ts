/**
 * The rule registry (DESIGN §10.2). Any change to a rule, to the normalisation it uses or to this list
 * changes what a report means, and must bump `RULESET_VERSION`. Reports signed under an older version
 * stay verifiable: verification reads the report, not the rules.
 */
import { toWellFormed } from "../normalise.js";
import { r01 } from "./r01.js";
import { r02 } from "./r02.js";
import { r03 } from "./r03.js";
import { r04 } from "./r04.js";
import { r05 } from "./r05.js";
import { r06 } from "./r06.js";
import { r07 } from "./r07.js";
import { r08 } from "./r08.js";
import { r09 } from "./r09.js";
import { r10 } from "./r10.js";
import { r11 } from "./r11.js";
import { r12 } from "../sanctions/r12.js";
import type { Rule, RuleContext, RuleId, RuleResult, Verdict } from "./types.js";

export const RULESET_VERSION = "2026.12.1";

export const RULES: readonly (readonly [RuleId, Rule])[] = [
  ["R01", r01],
  ["R02", r02],
  ["R03", r03],
  ["R04", r04],
  ["R05", r05],
  ["R06", r06],
  ["R07", r07],
  ["R08", r08],
  ["R09", r09],
  ["R10", r10],
  ["R11", r11],
  ["R12", r12],
];

const VERDICTS: readonly Verdict[] = ["pass", "fail", "needs_review"];
const MAX_DETAIL = 1000;

/** A detail is one bounded, well-formed string, whatever the documents held. */
function boundDetail(detail: string): string {
  return toWellFormed(detail.length > MAX_DETAIL ? `${detail.slice(0, MAX_DETAIL)}…` : detail);
}

/**
 * Runs every rule, in order. A rule that throws, or answers for another rule or with something that is
 * not a result, is reported as `needs_review`: a fault in a rule can never read as a pass. The error
 * text is not copied into the detail, since it may quote a document.
 */
export function runRules(
  ctx: RuleContext,
  rules: readonly (readonly [RuleId, Rule])[] = RULES,
): RuleResult[] {
  return rules.map(([id, rule]) => {
    const undecided: RuleResult = {
      id,
      result: "needs_review",
      detail: `Not decided: ${id} could not be evaluated`,
    };
    let result: Partial<RuleResult> | null | undefined;
    try {
      result = rule(ctx);
    } catch {
      return undecided;
    }
    if (typeof result !== "object" || result === null) return undecided;
    if (result.id !== id || result.result === undefined || !VERDICTS.includes(result.result))
      return undecided;
    if (typeof result.detail !== "string") return undecided;
    return { id, result: result.result, detail: boundDetail(result.detail) };
  });
}

export { createRuleContext, TitleFactsSchema } from "./context.js";
export { RULE_IDS } from "./types.js";
export type { FieldRead, Rule, RuleContext, RuleId, RuleResult, TitleFacts, Verdict } from "./types.js";
