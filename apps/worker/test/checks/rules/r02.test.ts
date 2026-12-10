import type { CheckExtraction } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { r02 } from "../../../src/checks/rules/r02.js";
import { absent, consistent, g, overAmount, run, ungrounded, withField, withFields } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

/** The consistent set (LC amount USD 48,500.00) with another invoice total and LC wording. */
function withAmounts(total: string, lc: { tolerance?: string; about?: boolean } = {}): CheckExtraction {
  return withFields(consistent(), [
    ["invoice", "totalAmount", g(total)],
    ["lc_terms", "amountTolerancePercent", lc.tolerance === undefined ? absent : g(lc.tolerance)],
    ["lc_terms", "aboutWording", lc.about ? g("ABOUT", "for an amount of about USD 48,500.00") : absent],
  ]);
}

describe("R02: the invoice amount does not exceed the LC amount", () => {
  it("passes when the invoice equals the LC amount", () => {
    expect(run(r02, consistent())).toEqual({
      id: "R02",
      result: "pass",
      detail: "Invoice USD 48,500.00 is within the LC amount USD 48,500.00",
    });
  });

  it("passes below the LC amount", () => {
    expect(run(r02, withAmounts("48499.99")).result).toBe("pass");
  });

  it("fails one cent over with no tolerance, with both amounts in the detail", () => {
    expect(run(r02, withAmounts("48500.01"))).toEqual({
      id: "R02",
      result: "fail",
      detail: "Invoice USD 48,500.01 exceeds the LC amount USD 48,500.00",
    });
  });

  it("fails the over-amount demo set, naming the invoice and LC amounts", () => {
    const result = run(r02, overAmount());
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("USD 51,500.00");
    expect(result.detail).toContain("USD 48,500.00");
  });

  describe("with a stated tolerance of 5% (limit USD 50,925.00)", () => {
    it.each([
      ["4.99% over", "50920.15", "pass"],
      ["exactly 5% over", "50925.00", "pass"],
      ["one cent beyond 5%", "50925.01", "fail"],
      ["5.01% over", "50929.85", "fail"],
    ] as const)("%s: %s gives %s", (_, total, expected) => {
      expect(run(r02, withAmounts(total, { tolerance: "5" })).result).toBe(expected);
    });

    it("says which tolerance it applied", () => {
      expect(run(r02, withAmounts("50920.15", { tolerance: "5" })).detail).toBe(
        "Invoice USD 50,920.15 is within the LC amount USD 48,500.00 plus the stated tolerance of 5%",
      );
      expect(run(r02, withAmounts("50929.85", { tolerance: "5" })).detail).toBe(
        "Invoice USD 50,929.85 exceeds the LC amount USD 48,500.00 plus the stated tolerance of 5%",
      );
    });

    it("reads a fractional tolerance and one written with a percent sign", () => {
      // 2.5% of 48,500.00 is 1,212.50: the limit is 49,712.50.
      expect(run(r02, withAmounts("49712.50", { tolerance: "2.5" })).result).toBe("pass");
      expect(run(r02, withAmounts("49712.51", { tolerance: "2.5%" })).result).toBe("fail");
    });
  });

  it("fails a currency mismatch, whatever the amounts", () => {
    const result = run(r02, withField(consistent(), "invoice", "currency", g("EUR", "TOTAL EUR 10.00")));
    expect(result).toEqual({ id: "R02", result: "fail", detail: "The invoice is in EUR and the LC in USD" });
    // Even when an amount cannot be read: two grounded currencies that differ are a failure by themselves.
    const noAmount = withFields(consistent(), [
      ["invoice", "currency", g("EUR")],
      ["invoice", "totalAmount", ungrounded("10.00")],
    ]);
    expect(run(r02, noAmount).result).toBe("fail");
  });

  describe('"about" or "approximately" without a percentage', () => {
    it("needs review when the invoice is over the stated amount", () => {
      const result = run(r02, withAmounts("50000.00", { about: true }));
      expect(result.result).toBe("needs_review");
      expect(result.detail).toBe(
        'Invoice USD 50,000.00 exceeds the LC amount USD 48,500.00, and the LC says "about" or "approximately" without a percentage',
      );
    });

    it("passes when the invoice is within the stated amount: no allowance is needed", () => {
      expect(run(r02, withAmounts("48500.00", { about: true })).result).toBe("pass");
    });

    it("uses the percentage when the LC states one as well", () => {
      expect(run(r02, withAmounts("50925.01", { about: true, tolerance: "5" })).result).toBe("fail");
    });
  });

  describe("a tolerance or about wording that is not grounded", () => {
    it("never rescues an invoice over the amount, and never fails it", () => {
      const tolerance = withField(
        withAmounts("50000.00"),
        "lc_terms",
        "amountTolerancePercent",
        ungrounded("10"),
      );
      expect(run(r02, tolerance).result).toBe("needs_review");
      expect(run(r02, tolerance).detail).toContain("lc_terms.amountTolerancePercent");

      const about = withField(withAmounts("50000.00"), "lc_terms", "aboutWording", ungrounded("ABOUT"));
      expect(run(r02, about).result).toBe("needs_review");
      expect(run(r02, about).detail).toContain("lc_terms.aboutWording");
    });

    it("does not matter when the invoice is within the stated amount", () => {
      const extraction = withField(consistent(), "lc_terms", "amountTolerancePercent", ungrounded("10"));
      expect(run(r02, extraction).result).toBe("pass");
    });
  });

  describe("values that are not in the agreed form need review, never a guess", () => {
    it.each([
      ["a grouped amount", "invoice", "totalAmount", "48,500.00"],
      ["a decimal comma", "invoice", "totalAmount", "48.500,00"],
      ["a space as separator", "invoice", "totalAmount", "48 500.00"],
      ["an apostrophe as separator", "invoice", "totalAmount", "48'500.00"],
      ["a negative amount", "invoice", "totalAmount", "-48500.00"],
      ["an exponent", "invoice", "totalAmount", "4.85e4"],
      ["a currency sign", "invoice", "totalAmount", "$48500.00"],
      ["full-width digits", "invoice", "totalAmount", "４８５００.００"],
      ["Arabic-Indic digits", "invoice", "totalAmount", "٤٨٥٠٠"],
      ["fractions of a cent", "invoice", "totalAmount", "48500.005"],
      ["no digits", "lc_terms", "amount", "FORTY-EIGHT THOUSAND"],
      ["a currency that is not a code", "invoice", "currency", "US$"],
      ["a currency name", "lc_terms", "currency", "DOLLARS"],
    ] as const)("%s", (_, type, name, value) => {
      const result = run(r02, withField(consistent(), type, name, g(value)));
      expect(result.result).toBe("needs_review");
      expect(result.detail).toContain(`${type}.${name}`);
    });

    it("a tolerance that is not a percentage from 0 to 100", () => {
      for (const tolerance of ["five", "-5", "101", "5,0", "+/- 5"]) {
        const result = run(r02, withAmounts("50000.00", { tolerance }));
        expect(result.result, tolerance).toBe("needs_review");
        expect(result.detail).toContain("lc_terms.amountTolerancePercent");
      }
    });
  });

  it("counts in the currency's own minor unit", () => {
    const yen = (total: string, limit: string) =>
      withFields(consistent(), [
        ["invoice", "currency", g("JPY")],
        ["lc_terms", "currency", g("JPY")],
        ["invoice", "totalAmount", g(total)],
        ["lc_terms", "amount", g(limit)],
      ]);
    expect(run(r02, yen("7250000", "7250000")).detail).toBe(
      "Invoice JPY 7,250,000 is within the LC amount JPY 7,250,000",
    );
    expect(run(r02, yen("7250001", "7250000")).result).toBe("fail");
    // The yen has no minor unit: half a yen is not an amount.
    expect(run(r02, yen("7250000.5", "7250000")).result).toBe("needs_review");
  });

  it("is exact where floating-point arithmetic is not", () => {
    // 0.1 + 0.2 > 0.3 in binary floating point. In cents, 30 is not more than 30.
    const sums = withFields(consistent(), [
      ["invoice", "totalAmount", g("0.30")],
      ["lc_terms", "amount", g("0.30")],
    ]);
    expect(run(r02, sums).result).toBe("pass");
    // 2^53 + 1 cents cannot be told from 2^53 as a double.
    const large = withFields(consistent(), [
      ["invoice", "totalAmount", g("90071992547409.93")],
      ["lc_terms", "amount", g("90071992547409.92")],
    ]);
    expect(run(r02, large).result).toBe("fail");
  });

  itNeedsEachField(r02, [
    ["invoice", "currency"],
    ["invoice", "totalAmount"],
    ["lc_terms", "currency"],
    ["lc_terms", "amount"],
  ]);
});
