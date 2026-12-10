import { describe, expect, it } from "vitest";

import { r07 } from "../../../src/checks/rules/r07.js";
import { consistent, g, run, withFields } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

const loading = (bill: string, lc: string) =>
  withFields(consistent(), [
    ["bill_of_lading", "portOfLoading", g(bill)],
    ["lc_terms", "portOfLoading", g(lc)],
  ]);

describe("R07: the bill shows the LC's ports of loading and discharge", () => {
  it("passes: COLOMBO, SRI LANKA matches COLOMBO, and HAMBURG matches HAMBURG, GERMANY", () => {
    expect(run(r07, consistent())).toEqual({
      id: "R07",
      result: "pass",
      detail: "The bill's ports of loading and discharge are the LC's",
    });
  });

  it.each([
    ["COLOMBO, SRI LANKA", "COLOMBO"],
    ["colombo", "Colombo, Sri Lanka"],
    ["Colombo (Sri Lanka)", "COLOMBO"],
    ["COLOMBO.", "  Colombo  "],
    ["Ho Chi Minh City, Vietnam", "HOCHIMINH CITY, VIET NAM"],
    ["COLOMBO, SRI LANKA", "Colombo, Sri-Lanka"],
  ])("passes for %j on the bill and %j in the LC", (bill, lc) => {
    expect(run(r07, loading(bill, lc)).result).toBe("pass");
  });

  it("fails a different port of loading, with both names", () => {
    expect(run(r07, loading("Galle, Sri Lanka", "COLOMBO"))).toEqual({
      id: "R07",
      result: "fail",
      detail: 'B/L port of loading "Galle, Sri Lanka" is not the LC port of loading "COLOMBO"',
    });
  });

  it("fails a different port of discharge", () => {
    const extraction = withFields(consistent(), [["bill_of_lading", "portOfDischarge", g("Bremerhaven")]]);
    const result = run(r07, extraction);
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("B/L port of discharge");
  });

  it.each([
    ["the same place name in two countries", "San Jose, Costa Rica", "San Jose, USA"],
    ["a port named only as part of another", "Port Colombo South", "Colombo"],
    ["a country where the LC names a port", "Sri Lanka", "Colombo, Sri Lanka"],
    ["a look-alike letter of another script", "C\u043El\u043Embo", "Colombo"],
  ])("fails %s", (_, bill, lc) => {
    expect(run(r07, loading(bill, lc)).result).toBe("fail");
  });

  it("needs review when a grounded port has no letter or digit", () => {
    const result = run(r07, loading(", ,", "COLOMBO"));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("bill_of_lading.portOfLoading is not a port name");
  });

  itNeedsEachField(r07, [
    ["bill_of_lading", "portOfLoading"],
    ["lc_terms", "portOfLoading"],
    ["bill_of_lading", "portOfDischarge"],
    ["lc_terms", "portOfDischarge"],
  ]);
});
