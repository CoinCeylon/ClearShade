import { describe, expect, it } from "vitest";

import { r09 } from "../../../src/checks/rules/r09.js";
import { consistent, g, run, ungrounded, withField, withFields } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

const quantities = (invoice: [string, string], packing: [string, string]) =>
  withFields(consistent(), [
    ["invoice", "quantity", g(invoice[0])],
    ["invoice", "quantityUnit", g(invoice[1])],
    ["packing_list", "quantity", g(packing[0])],
    ["packing_list", "quantityUnit", g(packing[1])],
  ]);

describe("R09: quantity and unit match between the invoice and the packing list", () => {
  it("passes when quantity and unit are equal (CARTONS and cartons are one unit)", () => {
    expect(run(r09, consistent())).toEqual({
      id: "R09",
      result: "pass",
      detail: "Quantity and unit match between the invoice and the packing list",
    });
  });

  it.each([
    [
      ["1200", "CARTONS"],
      ["1200", "carton"],
    ],
    [
      ["1200", "Ctns."],
      ["1200.0", "CTN"],
    ],
    [
      ["18000.50", "KGS"],
      ["18000.5", "kg"],
    ],
  ] as [[string, string], [string, string]][])("passes for %j and %j", (invoice, packing) => {
    expect(run(r09, quantities(invoice, packing)).result).toBe("pass");
  });

  it("fails when the quantities differ in the same unit, with both in the detail", () => {
    expect(run(r09, quantities(["1200", "CARTONS"], ["1190", "CARTONS"]))).toEqual({
      id: "R09",
      result: "fail",
      detail: 'Invoice quantity "1200" differs from the packing list\'s "1190"',
    });
  });

  it("needs review when the units differ, even if the numbers are equal", () => {
    const result = run(r09, quantities(["1200", "CARTONS"], ["1200", "KG"]));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toBe('Units differ: the invoice counts in "CARTONS" and the packing list in "KG"');
  });

  it("needs review, not fail, when the units differ and the numbers differ too", () => {
    expect(run(r09, quantities(["1200", "CARTONS"], ["18000", "KG"])).result).toBe("needs_review");
  });

  it("does not fail on differing numbers while a unit is not grounded", () => {
    const extraction = withField(
      quantities(["1200", "CARTONS"], ["1190", "CARTONS"]),
      "packing_list",
      "quantityUnit",
      ungrounded("CARTONS"),
    );
    expect(run(r09, extraction).result).toBe("needs_review");
  });

  it("needs review for a quantity that is not a plain number", () => {
    const result = run(r09, quantities(["1,200", "CARTONS"], ["1200", "CARTONS"]));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("invoice.quantity is not a plain decimal quantity");
  });

  it("needs review for a unit with no letter or digit", () => {
    const result = run(r09, quantities(["1200", "?"], ["1200", "CARTONS"]));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("invoice.quantityUnit is not a unit of quantity");
  });

  itNeedsEachField(r09, [
    ["invoice", "quantity"],
    ["invoice", "quantityUnit"],
    ["packing_list", "quantity"],
    ["packing_list", "quantityUnit"],
  ]);
});
