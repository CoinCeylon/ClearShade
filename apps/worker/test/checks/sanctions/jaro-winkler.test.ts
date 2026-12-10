import { describe, expect, it } from "vitest";

import { jaro, jaroWinkler } from "../../../src/checks/sanctions/match.js";

describe("Jaro-Winkler", () => {
  it.each([
    ["MARTHA", "MARHTA", 0.961],
    ["DWAYNE", "DUANE", 0.84],
    ["DIXON", "DICKSONX", 0.813],
  ])("matches the reference value for %s and %s", (a, b, expected) => {
    expect(jaroWinkler(a, b)).toBeCloseTo(expected, 3);
    expect(jaroWinkler(b, a)).toBeCloseTo(expected, 3);
  });

  it("is built on Jaro: MARTHA and MARHTA are 0.944 before the prefix boost", () => {
    expect(jaro("MARTHA", "MARHTA")).toBeCloseTo(0.9444, 4);
    expect(jaro("DWAYNE", "DUANE")).toBeCloseTo(0.8222, 4);
    expect(jaro("DIXON", "DICKSONX")).toBeCloseTo(0.7667, 4);
  });

  it("matches a character only within half the longer length, less one", () => {
    // A and D are three places from their twins: outside the window of two for six characters.
    expect(jaro("ABCDEF", "DBCAEF")).toBeCloseTo(0.7778, 4);
    // One place closer and they match, as a transposition.
    expect(jaro("ABCDEF", "CBADEF")).toBeCloseTo(0.9444, 4);
  });

  it("is 1 for equal strings and 0 for strings with nothing in common", () => {
    expect(jaroWinkler("SANCTIONED STAR", "SANCTIONED STAR")).toBe(1);
    expect(jaroWinkler("ABC", "XYZ")).toBe(0);
  });

  it("is 0 when either string is empty: an empty name is like nothing", () => {
    expect(jaroWinkler("", "")).toBe(0);
    expect(jaroWinkler("", "ABC")).toBe(0);
    expect(jaroWinkler("ABC", "")).toBe(0);
  });

  it("uses a prefix scale of 0.1 over at most four characters", () => {
    // Same Jaro value, longer common prefix: each shared leading character adds a tenth of what is missing.
    const base = jaro("ABCDEFX", "ABCDEFY");
    expect(jaroWinkler("ABCDEFX", "ABCDEFY")).toBeCloseTo(base + 4 * 0.1 * (1 - base), 12);
    const short = jaro("ABXDE", "ABYDE");
    expect(jaroWinkler("ABXDE", "ABYDE")).toBeCloseTo(short + 2 * 0.1 * (1 - short), 12);
  });

  it("gives no prefix boost to strings that are not already similar", () => {
    // CRATE and TRACE share letters but no prefix; ABXXXX and ABYYYY share only a prefix.
    expect(jaroWinkler("CRATE", "TRACE")).toBeCloseTo(0.7333, 4);
    expect(jaroWinkler("ABXXXX", "ABYYYY")).toBe(jaro("ABXXXX", "ABYYYY"));
    expect(jaro("ABXXXX", "ABYYYY")).toBeLessThan(0.7);
  });

  it("stays between 0 and 1", () => {
    for (const [a, b] of [
      ["A", "A"],
      ["A", "B"],
      ["AB", "BA"],
      ["AAAA", "AAAAAAAA"],
      ["SANCTIONED STAR", "STAR SANCTIONED"],
    ] as const) {
      expect(jaroWinkler(a, b)).toBeGreaterThanOrEqual(0);
      expect(jaroWinkler(a, b)).toBeLessThanOrEqual(1);
    }
  });
});
