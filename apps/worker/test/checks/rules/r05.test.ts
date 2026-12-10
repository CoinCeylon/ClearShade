import { describe, expect, it } from "vitest";

import { r05 } from "../../../src/checks/rules/r05.js";
import { consistent, g, run, withField } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

/** The consistent set (latest shipment date 2026-12-10) shipped on another day. */
const shippedOn = (date: string) => withField(consistent(), "bill_of_lading", "shippedOnBoardDate", g(date));

describe("R05: shipped on or before the latest shipment date", () => {
  it("passes when shipped before the latest date", () => {
    expect(run(r05, consistent())).toEqual({
      id: "R05",
      result: "pass",
      detail: "Shipped on 2026-12-03, on or before the latest shipment date 2026-12-10",
    });
  });

  it("passes when shipped on the latest date", () => {
    expect(run(r05, shippedOn("2026-12-10")).result).toBe("pass");
  });

  it("fails when shipped one day later", () => {
    expect(run(r05, shippedOn("2026-12-11"))).toEqual({
      id: "R05",
      result: "fail",
      detail: "Shipped on 2026-12-11, after the latest shipment date 2026-12-10",
    });
  });

  it("compares calendar days across a month and a year end", () => {
    const latest = (date: string) =>
      withField(shippedOn("2027-01-01"), "lc_terms", "latestShipmentDate", g(date));
    expect(run(r05, latest("2026-12-31")).result).toBe("fail");
    expect(run(r05, latest("2027-01-01")).result).toBe("pass");
  });

  it.each([
    "3 December 2026",
    "03/12/2026",
    "2026-12-03T23:30:00-05:00",
    "2026-12-03T00:00:00Z",
    "2026-02-30",
    "2026-13-01",
    "20261203",
    "0000-00-00",
    "",
  ])("needs review for a shipped-on-board date that is not a real YYYY-MM-DD date: %j", (date) => {
    const result = run(r05, shippedOn(date));
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("bill_of_lading.shippedOnBoardDate is not a YYYY-MM-DD date");
  });

  itNeedsEachField(r05, [
    ["bill_of_lading", "shippedOnBoardDate"],
    ["lc_terms", "latestShipmentDate"],
  ]);
});
