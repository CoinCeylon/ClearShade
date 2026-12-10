import { describe, expect, it } from "vitest";

import { r01 } from "../../../src/checks/rules/r01.js";
import { consistent, g, run, withField } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

describe("R01: the invoice is from the beneficiary, to the applicant", () => {
  it("passes when the names differ only in case, punctuation and legal suffix", () => {
    // "Demo Tea Exporters (Pvt) Ltd" on the invoice, "DEMO TEA EXPORTERS PRIVATE LIMITED" in the LC.
    expect(run(r01, consistent())).toEqual({
      id: "R01",
      result: "pass",
      detail: "The invoice is issued by the beneficiary and made out to the applicant",
    });
  });

  it.each([
    ["Demo Importer G.m.b.H.", "Demo Importer GmbH"],
    ["DEMO IMPORTER GESELLSCHAFT MIT BESCHRÄNKTER HAFTUNG", "Demo Importer GmbH"],
    ["Demo-Importer GmbH", "Demo Importer GmbH"],
    ["  demo   importer\tgmbh ", "Demo Importer GmbH"],
  ])("passes for the buyer %j against the applicant %j", (buyer, applicant) => {
    const extraction = withField(
      withField(consistent(), "invoice", "buyer", g(buyer)),
      "lc_terms",
      "applicant",
      g(applicant),
    );
    expect(run(r01, extraction).result).toBe("pass");
  });

  it("fails when the seller is not the beneficiary, with both names in the detail", () => {
    const result = run(r01, withField(consistent(), "invoice", "seller", g("Other Tea Traders Ltd")));
    expect(result.result).toBe("fail");
    expect(result.detail).toBe(
      'Invoice seller "Other Tea Traders Ltd" is not the LC beneficiary "DEMO TEA EXPORTERS PRIVATE LIMITED"',
    );
  });

  it("fails when the buyer is not the applicant", () => {
    const result = run(r01, withField(consistent(), "invoice", "buyer", g("Demo Importer AG")));
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("Invoice buyer");
  });

  it("does not take a look-alike letter of another script for the same name", () => {
    // The "о" in "Importer" is Cyrillic U+043E.
    const result = run(r01, withField(consistent(), "invoice", "buyer", g("Demo Imp\u043Erter GmbH")));
    expect(result.result).toBe("fail");
  });

  it("needs review when a grounded name has no letter or digit to compare", () => {
    const result = run(r01, withField(consistent(), "invoice", "seller", g("—")));
    expect(result).toMatchObject({ result: "needs_review" });
    expect(result.detail).toContain("invoice.seller is not a party name");
  });

  it("fails on a grounded mismatch even when the other pair cannot be read", () => {
    const extraction = withField(
      withField(consistent(), "invoice", "seller", g("Other Tea Traders Ltd")),
      "lc_terms",
      "applicant",
      { value: "X", quote: "X", page: 1, grounded: false },
    );
    expect(run(r01, extraction).result).toBe("fail");
  });

  itNeedsEachField(r01, [
    ["invoice", "seller"],
    ["lc_terms", "beneficiary"],
    ["invoice", "buyer"],
    ["lc_terms", "applicant"],
  ]);
});
