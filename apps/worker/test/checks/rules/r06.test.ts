import { describe, expect, it } from "vitest";

import { utcDateOf } from "../../../src/checks/normalise.js";
import { r06 } from "../../../src/checks/rules/r06.js";
import { absent, consistent, g, run, ungrounded, withField, withFields } from "../fixtures.js";
import { itNeedsEachField } from "./helpers.js";

/* The consistent set: shipped on 2026-12-03, LC expiry 2026-12-31, no presentation period stated. */
const on = (presentationDate: string, extraction = consistent()) =>
  run(r06, extraction, { presentationDate });
const withPeriod = (days: string) => withField(consistent(), "lc_terms", "presentationPeriodDays", g(days));
const withExpiry = (date: string) => withField(consistent(), "lc_terms", "expiryDate", g(date));

describe("R06: presented within the period after shipment, and before the LC expires", () => {
  it("passes 9 days after shipment", () => {
    expect(on("2026-12-12")).toEqual({
      id: "R06",
      result: "pass",
      detail: "Presented 9 days after shipment",
    });
  });

  it("passes on day 21 and fails on day 22", () => {
    expect(on("2026-12-24")).toEqual({
      id: "R06",
      result: "pass",
      detail: "Presented 21 days after shipment",
    });
    expect(on("2026-12-25")).toEqual({
      id: "R06",
      result: "fail",
      detail: "Presented 22 days after shipment; UCP 600 allows 21",
    });
  });

  it("passes on the day of shipment and the day after", () => {
    expect(on("2026-12-03").detail).toBe("Presented 0 days after shipment");
    expect(on("2026-12-04").detail).toBe("Presented 1 day after shipment");
  });

  it("fails within 21 days but after the LC expired", () => {
    expect(on("2026-12-12", withExpiry("2026-12-11"))).toEqual({
      id: "R06",
      result: "fail",
      detail: "Presented on 2026-12-12, after the LC expired on 2026-12-11",
    });
  });

  it("passes on the expiry date itself", () => {
    expect(on("2026-12-12", withExpiry("2026-12-12")).result).toBe("pass");
  });

  it("reports both failures when late and expired", () => {
    const result = on("2026-12-30", withExpiry("2026-12-28"));
    expect(result.result).toBe("fail");
    expect(result.detail).toBe(
      "Presented 27 days after shipment; UCP 600 allows 21; Presented on 2026-12-30, after the LC expired on 2026-12-28",
    );
  });

  describe("a 15-day period stated by the LC", () => {
    it("is honoured: day 15 passes, day 16 fails", () => {
      expect(on("2026-12-18", withPeriod("15")).result).toBe("pass");
      expect(on("2026-12-19", withPeriod("15"))).toEqual({
        id: "R06",
        result: "fail",
        detail: "Presented 16 days after shipment; the LC allows 15",
      });
    });

    it("can be longer than 21 days", () => {
      expect(on("2026-12-28", withPeriod("30")).result).toBe("pass");
    });

    it("needs review when it is not grounded, whichever number the model gave", () => {
      const short = on(
        "2026-12-12",
        withField(consistent(), "lc_terms", "presentationPeriodDays", ungrounded("5")),
      );
      const long = on(
        "2026-12-12",
        withField(consistent(), "lc_terms", "presentationPeriodDays", ungrounded("99")),
      );
      expect(short.result).toBe("needs_review");
      expect(short.detail).toContain("lc_terms.presentationPeriodDays");
      expect(long).toEqual(short);
    });

    it("needs review when it is not a whole number of days", () => {
      for (const period of ["fifteen", "15.5", "-15", "15 days"]) {
        const result = on("2026-12-12", withPeriod(period));
        expect(result.result, period).toBe("needs_review");
        expect(result.detail).toContain("lc_terms.presentationPeriodDays is not a whole number of days");
      }
    });
  });

  describe("the presentation date is the UTC date of the check", () => {
    // Day 21 after shipment on 2026-12-03 is 2026-12-24, in UTC.
    it("the last millisecond of day 21 passes; the first of day 22 fails", () => {
      expect(on(utcDateOf(new Date("2026-12-24T23:59:59.999Z"))).result).toBe("pass");
      expect(on(utcDateOf(new Date("2026-12-25T00:00:00.000Z"))).result).toBe("fail");
    });

    it("an instant written with an offset is placed on its UTC day", () => {
      // 01:00 on the 25th in Colombo (+05:30) is still the 24th in UTC.
      expect(on(utcDateOf(new Date("2026-12-25T01:00:00+05:30"))).result).toBe("pass");
      // 20:00 on the 24th in New York (-05:00) is already the 25th in UTC.
      expect(on(utcDateOf(new Date("2026-12-24T20:00:00-05:00"))).result).toBe("fail");
    });

    it("the same instant gives the same date in any time zone of the machine", () => {
      const original = process.env.TZ;
      try {
        for (const zone of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Asia/Colombo", "UTC"]) {
          process.env.TZ = zone;
          // The zone really changed: local midnight is no longer UTC midnight, except in UTC.
          expect(new Date(2026, 11, 25).getTimezoneOffset() === 0, zone).toBe(zone === "UTC");
          expect(utcDateOf(new Date("2026-12-24T23:59:59.999Z")), zone).toBe("2026-12-24");
          expect(utcDateOf(new Date("2026-12-25T00:00:00.000Z")), zone).toBe("2026-12-25");
          expect(on("2026-12-24").result, zone).toBe("pass");
          expect(on("2026-12-25").result, zone).toBe("fail");
        }
      } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
      }
    });
  });

  it("counts days across a leap day", () => {
    const shipped = (date: string) =>
      withFields(consistent(), [
        ["bill_of_lading", "shippedOnBoardDate", g(date)],
        ["lc_terms", "expiryDate", g("2028-12-31")],
      ]);
    // 2028 is a leap year: 21 days after 2028-02-15 is 2028-03-07.
    expect(on("2028-03-07", shipped("2028-02-15")).result).toBe("pass");
    expect(on("2028-03-08", shipped("2028-02-15")).result).toBe("fail");
  });

  it("passes, and says so plainly, when the check is dated before the shipment", () => {
    expect(on("2026-12-01")).toEqual({
      id: "R06",
      result: "pass",
      detail: "Presented on 2026-12-01, before the shipped-on-board date 2026-12-03",
    });
  });

  it("fails after expiry even when the shipment date cannot be read", () => {
    const extraction = withFields(consistent(), [
      ["bill_of_lading", "shippedOnBoardDate", ungrounded("2026-12-03")],
      ["lc_terms", "expiryDate", g("2026-12-11")],
    ]);
    expect(on("2026-12-12", extraction).result).toBe("fail");
  });

  it("uses 21 days when the LC states no period", () => {
    expect(
      on("2026-12-24", withField(consistent(), "lc_terms", "presentationPeriodDays", absent)).result,
    ).toBe("pass");
  });

  itNeedsEachField(r06, [
    ["bill_of_lading", "shippedOnBoardDate"],
    ["lc_terms", "expiryDate"],
  ]);
});
