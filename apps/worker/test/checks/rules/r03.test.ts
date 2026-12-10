import { describe, expect, it } from "vitest";

import { r03 } from "../../../src/checks/rules/r03.js";
import { consistent, g, run, withField } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

describe("R03: the invoice's goods description corresponds with the LC's", () => {
  it("passes when every significant word of the LC description is on the invoice", () => {
    // LC: "CEYLON BLACK TEA, GRADE BOP". Invoice: "1,200 cartons of Ceylon black tea, grade BOP".
    expect(run(r03, consistent())).toEqual({
      id: "R03",
      result: "pass",
      detail: "Every significant word of the LC goods description is on the invoice",
    });
  });

  it("ignores case, punctuation, word order and joining words", () => {
    const extraction = withField(
      withField(consistent(), "lc_terms", "goodsDescription", g("Tea of Ceylon (black), the grade: BOP")),
      "invoice",
      "goodsDescription",
      g("BOP GRADE BLACK CEYLON TEA"),
    );
    expect(run(r03, extraction).result).toBe("pass");
  });

  it("needs review, and never fails, when a word of the LC description is missing", () => {
    const result = run(
      r03,
      withField(consistent(), "invoice", "goodsDescription", g("1,200 cartons of green tea")),
    );
    expect(result.result).toBe("needs_review");
    expect(result.detail).toBe(
      'Words of the LC goods description not on the invoice: "CEYLON, BLACK, GRADE, BOP"',
    );
  });

  it("matches whole words only: TEA is not found inside STEAM", () => {
    const extraction = withField(
      withField(consistent(), "lc_terms", "goodsDescription", g("TEA")),
      "invoice",
      "goodsDescription",
      g("STEAM CLEANERS"),
    );
    expect(run(r03, extraction).result).toBe("needs_review");
  });

  it("never fails, whatever the two descriptions say", () => {
    for (const invoice of ["", "x", "MACHINE PARTS", "NOT TEA AT ALL", "🫖", "CEYLON"]) {
      const result = run(r03, withField(consistent(), "invoice", "goodsDescription", g(invoice)));
      expect(result.result, invoice).not.toBe("fail");
      expect(result.result, invoice).not.toBe("pass");
    }
  });

  it("needs review when the LC description has no significant word", () => {
    const result = run(
      r03,
      withField(consistent(), "lc_terms", "goodsDescription", g("as per the, of and to")),
    );
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("no significant words");
  });

  itNeedsEachField(r03, [
    ["invoice", "goodsDescription"],
    ["lc_terms", "goodsDescription"],
  ]);
});
