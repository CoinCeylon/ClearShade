import { describe, expect, it } from "vitest";

import { r10 } from "../../../src/checks/rules/r10.js";
import { consistent, g, run, withField } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

describe("R10: the bill's consignee and notify party are the LC's", () => {
  it("passes when both match after normalisation", () => {
    // "TO THE ORDER OF BANK C" against "To the order of Bank C"; "Demo Importer GmbH" against "DEMO IMPORTER GMBH".
    expect(run(r10, consistent())).toEqual({
      id: "R10",
      result: "pass",
      detail: "The bill's consignee and notify party are the LC's",
    });
  });

  it("fails a different consignee, with both names", () => {
    const result = run(r10, withField(consistent(), "bill_of_lading", "consignee", g("Demo Importer GmbH")));
    expect(result).toEqual({
      id: "R10",
      result: "fail",
      detail: 'B/L consignee "Demo Importer GmbH" is not the LC consignee "To the order of Bank C"',
    });
  });

  it("fails a different notify party", () => {
    const result = run(
      r10,
      withField(consistent(), "bill_of_lading", "notifyParty", g("Other Forwarding Ltd")),
    );
    expect(result.result).toBe("fail");
    expect(result.detail).toContain("B/L notify party");
  });

  it("does not take one bank's order for another's", () => {
    const result = run(
      r10,
      withField(consistent(), "bill_of_lading", "consignee", g("TO THE ORDER OF BANK B")),
    );
    expect(result.result).toBe("fail");
  });

  itNeedsEachField(r10, [
    ["bill_of_lading", "consignee"],
    ["lc_terms", "consignee"],
    ["bill_of_lading", "notifyParty"],
    ["lc_terms", "notifyParty"],
  ]);
});
