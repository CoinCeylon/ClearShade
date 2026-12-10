import { describe, expect, it } from "vitest";

import { r04 } from "../../../src/checks/rules/r04.js";
import { absent, consistent, g, run, ungrounded, withField, withFields, withStatus } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

describe("R04: the documents do not conflict", () => {
  it("passes when B/L number, packages, gross weight and currency agree", () => {
    // Gross weight is "18600" on the packing list and "18600.0" on the bill: the same weight.
    expect(run(r04, consistent())).toEqual({
      id: "R04",
      result: "pass",
      detail: "B/L number, packages, gross weight and currency agree across the documents",
    });
  });

  it("passes when the invoice and the packing list show no B/L number at all", () => {
    const extraction = withFields(consistent(), [
      ["invoice", "blNumber", absent],
      ["packing_list", "blNumber", absent],
    ]);
    expect(run(r04, extraction).result).toBe("pass");
  });

  it("reads a B/L number the way the registry does: separators, spacing and case do not matter", () => {
    const extraction = withField(
      consistent(),
      "invoice",
      "blNumber",
      g("cs dol/000123", "B/L cs dol/000123"),
    );
    expect(run(r04, extraction).result).toBe("pass");
  });

  it("fails a different B/L number on the invoice, with both quotes in the detail", () => {
    const extraction = withField(
      consistent(),
      "invoice",
      "blNumber",
      g("CS-DOL-000124", "B/L No. CS-DOL-000124"),
    );
    expect(run(r04, extraction)).toEqual({
      id: "R04",
      result: "fail",
      detail:
        'Conflicting B/L number: the invoice shows "B/L No. CS-DOL-000124", the bill of lading shows "Bill of Lading No. CS-DOL-000123"',
    });
  });

  it("fails a different B/L number on the packing list", () => {
    const extraction = withField(
      consistent(),
      "packing_list",
      "blNumber",
      g("CS-DOL-999999", "B/L: CS-DOL-999999"),
    );
    const result = run(r04, extraction);
    expect(result.result).toBe("fail");
    expect(result.detail).toContain('the packing list shows "B/L: CS-DOL-999999"');
    expect(result.detail).toContain('the bill of lading shows "Bill of Lading No. CS-DOL-000123"');
  });

  it("fails when packages differ, with both quotes", () => {
    const result = run(
      r04,
      withField(consistent(), "packing_list", "packages", g("1190", "Packages: 1,190")),
    );
    expect(result.result).toBe("fail");
    expect(result.detail).toBe(
      'Conflicting packages: the bill of lading shows "1,200 CARTONS", the packing list shows "Packages: 1,190"',
    );
  });

  it("fails when gross weight differs, with both quotes", () => {
    const extraction = withField(
      consistent(),
      "packing_list",
      "grossWeightKg",
      g("18600.5", "Gross weight: 18,600.5 kg"),
    );
    const result = run(r04, extraction);
    expect(result.result).toBe("fail");
    expect(result.detail).toContain('the bill of lading shows "Gross weight 18,600.0 KGS"');
    expect(result.detail).toContain('the packing list shows "Gross weight: 18,600.5 kg"');
  });

  it("fails when the invoice and the LC are in different currencies", () => {
    const result = run(r04, withField(consistent(), "invoice", "currency", g("EUR", "TOTAL EUR 48,500.00")));
    expect(result.result).toBe("fail");
    expect(result.detail).toBe(
      'Conflicting currency: the invoice shows "TOTAL EUR 48,500.00", the LC shows "Amount: USD 48,500.00"',
    );
  });

  it("lists every conflict", () => {
    const extraction = withFields(consistent(), [
      ["invoice", "blNumber", g("CS-DOL-000124")],
      ["packing_list", "packages", g("1190")],
    ]);
    const result = run(r04, extraction);
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("Conflicting B/L number");
    expect(result.detail).toContain("Conflicting packages");
  });

  it("fails on a grounded conflict even when another field cannot be read", () => {
    const extraction = withFields(consistent(), [
      ["packing_list", "packages", g("1190")],
      ["packing_list", "grossWeightKg", ungrounded("1")],
    ]);
    expect(run(r04, extraction).result).toBe("fail");
  });

  describe("a B/L number shown on the invoice that cannot be used", () => {
    it("needs review when it is not grounded: it can neither clear nor fail the rule", () => {
      const same = run(r04, withField(consistent(), "invoice", "blNumber", ungrounded("CS-DOL-000123")));
      const other = run(r04, withField(consistent(), "invoice", "blNumber", ungrounded("CS-DOL-000124")));
      expect(same.result).toBe("needs_review");
      expect(same.detail).toContain("invoice.blNumber");
      expect(other).toEqual(same);
    });

    it("needs review when the invoice is a scan", () => {
      expect(run(r04, withStatus(consistent(), "invoice", "needs_human_confirmation")).result).toBe(
        "needs_review",
      );
    });

    it("needs review when it is not a bill of lading number: a Cyrillic О is not a Latin O", () => {
      const result = run(r04, withField(consistent(), "invoice", "blNumber", g("CS-D\u041EL-000123")));
      expect(result.result).toBe("needs_review");
      expect(result.detail).toContain("invoice.blNumber is not a bill of lading number");
    });
  });

  it("needs review for a count or weight that is not a plain number", () => {
    const packages = run(r04, withField(consistent(), "packing_list", "packages", g("1,200")));
    expect(packages.result).toBe("needs_review");
    expect(packages.detail).toContain("packing_list.packages is not a whole number");
    const weight = run(r04, withField(consistent(), "bill_of_lading", "grossWeightKg", g("18.600,0")));
    expect(weight.result).toBe("needs_review");
    expect(weight.detail).toContain("bill_of_lading.grossWeightKg is not a plain decimal weight");
  });

  itNeedsEachField(r04, [
    ["bill_of_lading", "blNumber"],
    ["bill_of_lading", "packages"],
    ["packing_list", "packages"],
    ["bill_of_lading", "grossWeightKg"],
    ["packing_list", "grossWeightKg"],
    ["invoice", "currency"],
    ["lc_terms", "currency"],
  ]);
});
