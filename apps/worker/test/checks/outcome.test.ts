import type { DocumentReadStatus } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { decideOutcome } from "../../src/checks/outcome.js";
import { buildReport } from "../../src/checks/report.js";
import type { Verdict } from "../../src/checks/rules/index.js";
import {
  consistent,
  g,
  NOW,
  refused,
  TITLE,
  TITLE_ID,
  withField,
  withStatus,
  without,
  SANCTIONS,
} from "./fixtures.js";

const VERDICTS: Verdict[] = ["pass", "fail", "needs_review"];
const READ: DocumentReadStatus[] = ["extracted", "extracted", "extracted", "extracted"];
const rules = (...results: Verdict[]) => results.map((result) => ({ result }));

describe("the outcome: fail > needs_review > pass", () => {
  it("passes only when every rule passes and every document was read", () => {
    expect(decideOutcome(rules("pass", "pass", "pass"), READ)).toBe("pass");
  });

  it("needs review when any rule needs review and none fails", () => {
    expect(decideOutcome(rules("pass", "needs_review", "pass"), READ)).toBe("needs_review");
  });

  it("fails when any rule fails, whatever the others say", () => {
    expect(decideOutcome(rules("pass", "fail", "pass"), READ)).toBe("fail");
    expect(decideOutcome(rules("needs_review", "fail", "needs_review"), READ)).toBe("fail");
    expect(decideOutcome(rules("fail"), ["needs_human_review"])).toBe("fail");
  });

  it("holds for every combination of three rule results", () => {
    for (const a of VERDICTS)
      for (const b of VERDICTS)
        for (const c of VERDICTS) {
          const all = [a, b, c];
          const expected = all.includes("fail")
            ? "fail"
            : all.includes("needs_review")
              ? "needs_review"
              : "pass";
          expect(decideOutcome(rules(a, b, c), READ), all.join(",")).toBe(expected);
        }
  });

  it.each(["needs_human_review", "needs_human_confirmation"] as const)(
    "a document that is %s forces needs_review even when every rule passes",
    (status) => {
      expect(decideOutcome(rules("pass", "pass"), ["extracted", status, "extracted", "extracted"])).toBe(
        "needs_review",
      );
    },
  );

  it("a document status never turns a fail into needs_review", () => {
    expect(decideOutcome(rules("pass", "fail"), ["needs_human_confirmation", "extracted"])).toBe("fail");
  });

  it("treats anything that is not a pass as not a pass", () => {
    const strange = [{ result: "ok" as unknown as Verdict }];
    expect(decideOutcome(strange, READ)).toBe("needs_review");
    expect(decideOutcome(rules("pass"), ["unknown" as unknown as DocumentReadStatus])).toBe("needs_review");
  });

  it("refuses an empty list of rule results: no rules is not a pass", () => {
    expect(() => decideOutcome([], READ)).toThrow(RangeError);
  });
});

describe("the outcome of a report", () => {
  const outcomeOf = (extraction: ReturnType<typeof consistent>) =>
    buildReport({ titleId: TITLE_ID, extraction, title: TITLE, now: NOW, sanctions: SANCTIONS }).outcome;

  it("is pass for the consistent set", () => {
    expect(outcomeOf(consistent())).toBe("pass");
  });

  it("is fail when one rule fails", () => {
    expect(outcomeOf(withField(consistent(), "invoice", "totalAmount", g("48500.01")))).toBe("fail");
  });

  it("is needs_review when a document is a scan, was not read by the model, or is missing", () => {
    expect(outcomeOf(withStatus(consistent(), "packing_list", "needs_human_confirmation"))).toBe(
      "needs_review",
    );
    expect(outcomeOf(refused(consistent(), "packing_list"))).toBe("needs_review");
    expect(outcomeOf(without(consistent(), "packing_list"))).toBe("needs_review");
  });

  it("is fail when a rule fails and another document needs a person", () => {
    const extraction = withStatus(
      withField(consistent(), "invoice", "totalAmount", g("48500.01")),
      "packing_list",
      "needs_human_confirmation",
    );
    expect(outcomeOf(extraction)).toBe("fail");
  });

  it("is never pass with no documents at all", () => {
    expect(outcomeOf({ model: "claude-opus-5-5", documents: [] })).toBe("needs_review");
  });
});
