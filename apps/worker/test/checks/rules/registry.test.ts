import { describe, expect, it } from "vitest";

import { isWellFormed } from "../../../src/checks/normalise.js";
import {
  createRuleContext,
  RULE_IDS,
  RULES,
  RULESET_VERSION,
  runRules,
  type Rule,
  type RuleResult,
} from "../../../src/checks/rules/index.js";
import { consistent, PRESENTATION_DATE, TITLE, SANCTIONS } from "../fixtures.js";

const ctx = () =>
  createRuleContext({
    extraction: consistent(),
    presentationDate: PRESENTATION_DATE,
    title: TITLE,
    sanctions: SANCTIONS,
  });

describe("the rule registry", () => {
  it("is ruleset 2026.12.1: R12 was added to 2026.12", () => {
    expect(RULESET_VERSION).toBe("2026.12.1");
  });

  it("holds R01 to R12, once each, in order", () => {
    expect(RULES.map(([id]) => id)).toEqual([
      "R01",
      "R02",
      "R03",
      "R04",
      "R05",
      "R06",
      "R07",
      "R08",
      "R09",
      "R10",
      "R11",
      "R12",
    ]);
    expect(RULE_IDS).toEqual(RULES.map(([id]) => id));
  });

  it("each rule answers under its own ID", () => {
    for (const [id, rule] of RULES) expect(rule(ctx()).id).toBe(id);
  });

  it("every rule passes on the consistent set", () => {
    expect(runRules(ctx()).map((rule) => [rule.id, rule.result])).toEqual(RULE_IDS.map((id) => [id, "pass"]));
  });

  it("rules are pure: the same context gives the same results, and the input is not changed", () => {
    const extraction = consistent();
    const before = JSON.stringify(extraction);
    const context = createRuleContext({
      extraction,
      presentationDate: PRESENTATION_DATE,
      title: TITLE,
      sanctions: SANCTIONS,
    });
    expect(runRules(context)).toEqual(runRules(context));
    expect(JSON.stringify(extraction)).toBe(before);
  });
});

describe("the rule context", () => {
  it("refuses a presentation date that is not a UTC calendar date", () => {
    for (const presentationDate of [
      "12 December 2026",
      "2026-12-12T08:00:00Z",
      "2026-02-30",
      " 2026-12-12",
      "",
    ])
      expect(
        () =>
          createRuleContext({
            extraction: consistent(),
            presentationDate,
            title: TITLE,
            sanctions: SANCTIONS,
          }),
        presentationDate,
      ).toThrow(RangeError);
  });

  it("refuses title data that is not the carrier's record and the datum's commitment", () => {
    for (const title of [
      { ...TITLE, docSalt: "02" },
      { ...TITLE, docCommitment: "ZZ".repeat(32) },
      { ...TITLE, vessel: 7 as unknown as string },
    ])
      expect(() =>
        createRuleContext({
          extraction: consistent(),
          presentationDate: PRESENTATION_DATE,
          title,
          sanctions: SANCTIONS,
        }),
      ).toThrow();
  });
});

describe("runRules guards", () => {
  const SECRET_TEXT = "text copied from a document";

  it("reports a rule that throws as needs_review, without the error's text", () => {
    const throws: Rule = () => {
      throw new Error(SECRET_TEXT);
    };
    expect(runRules(ctx(), [["R03", throws]])).toEqual([
      { id: "R03", result: "needs_review", detail: "Not decided: R03 could not be evaluated" },
    ]);
  });

  it("does not accept a result given under another rule's ID", () => {
    const impostor: Rule = () => ({ id: "R02", result: "pass", detail: "fine" });
    expect(runRules(ctx(), [["R01", impostor]])).toEqual([
      { id: "R01", result: "needs_review", detail: "Not decided: R01 could not be evaluated" },
    ]);
  });

  it("does not accept a result that is not pass, fail or needs_review", () => {
    const odd = (() => ({ id: "R01", result: "PASS", detail: "fine" })) as unknown as Rule;
    const noDetail = (() => ({ id: "R01", result: "pass" })) as unknown as Rule;
    const nothing = (() => undefined) as unknown as Rule;
    for (const rule of [odd, noDetail, nothing])
      expect(runRules(ctx(), [["R01", rule]])[0]?.result).toBe("needs_review");
  });

  it("drops anything a rule returns beyond id, result and detail", () => {
    const extra = (() => ({ id: "R01", result: "pass", detail: "fine", outcome: "pass" })) as unknown as Rule;
    expect(runRules(ctx(), [["R01", extra]])).toEqual([{ id: "R01", result: "pass", detail: "fine" }]);
  });

  it("bounds a detail and keeps it well-formed", () => {
    const long: Rule = () => ({ id: "R01", result: "fail", detail: "x".repeat(5000) });
    const broken: Rule = () => ({ id: "R02", result: "fail", detail: `cut \uD83E` });
    const split: Rule = () => ({ id: "R03", result: "fail", detail: `${"x".repeat(999)}🫖tail` });
    const results: RuleResult[] = runRules(ctx(), [
      ["R01", long],
      ["R02", broken],
      ["R03", split],
    ]);
    expect(results[0]?.detail).toBe(`${"x".repeat(1000)}…`);
    expect(results[1]?.detail).toBe("cut \uFFFD");
    for (const result of results) {
      expect(result.result).toBe("fail");
      expect(result.detail.length).toBeLessThanOrEqual(1001);
      expect(isWellFormed(result.detail)).toBe(true);
    }
  });
});
