import { describe, expect, it } from "vitest";

import { HOUR_MS, WEEK_MS, roundUpTo, roundUpToHour, roundUpToWeek } from "../src/index.js";

describe("roundUpTo", () => {
  it("round_up_to_week_edges", () => {
    expect(roundUpToWeek(0)).toBe(0);
    expect(roundUpToWeek(1)).toBe(WEEK_MS);
    expect(roundUpToWeek(WEEK_MS)).toBe(WEEK_MS);
    expect(roundUpToWeek(WEEK_MS + 1)).toBe(2 * WEEK_MS);
    const t = Date.UTC(2026, 11, 9, 16, 30);
    const r = roundUpToWeek(t);
    expect(r % WEEK_MS).toBe(0);
    expect(r).toBeGreaterThanOrEqual(t);
    expect(r - t).toBeLessThan(WEEK_MS);
    const far = Date.UTC(2100, 0, 1);
    expect(roundUpToWeek(far) % WEEK_MS).toBe(0);
  });

  it("rounds to the hour", () => {
    expect(roundUpToHour(HOUR_MS - 1)).toBe(HOUR_MS);
    expect(roundUpToHour(3 * HOUR_MS)).toBe(3 * HOUR_MS);
  });

  it("rejects bad inputs", () => {
    expect(() => roundUpTo(-1, WEEK_MS)).toThrow(RangeError);
    expect(() => roundUpTo(1.5, WEEK_MS)).toThrow(RangeError);
    expect(() => roundUpTo(1, 0)).toThrow(RangeError);
    expect(() => roundUpTo(Number.MAX_SAFE_INTEGER, WEEK_MS)).toThrow(RangeError);
  });
});
