import { describe, expect, it } from "vitest";

import { canonicalJson } from "../src/index.js";

const ch = (...codes: number[]): string => String.fromCodePoint(...codes);
const BS = ch(0x5c);
const Q = ch(0x22);

describe("canonicalJson", () => {
  it("canonical_json_rfc8785_examples", () => {
    // RFC 8785 section 3.2.2 sample input and section 3.2.3 expected output.
    const input: unknown = {
      // The RFC's literal deliberately has more digits than a double holds; that rounding is what it tests.
      // eslint-disable-next-line no-loss-of-precision
      numbers: [333333333.33333329, 1e30, 4.5, 2e-3, 0.000000000000000000000000001],
      string: ch(0x20ac) + "$" + ch(0x0f) + ch(0x0a) + "A'B" + Q + BS + BS + Q + "/",
      literals: [null, true, false],
    };
    const expectedString =
      ch(0x20ac) + "$" + BS + "u000f" + BS + "nA'B" + BS + Q + BS + BS + BS + BS + BS + Q + "/";
    const expected =
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"' +
      expectedString +
      '"}';
    expect(canonicalJson(input)).toBe(expected);
  });

  it("sorts keys by UTF-16 code units (RFC 8785 section 3.2.3 sorting example)", () => {
    const entries: [string, string][] = [
      [ch(0x20ac), "Euro Sign"],
      [ch(0x0d), "Carriage Return"],
      [ch(0xfb33), "Hebrew Letter Dalet With Dagesh"],
      ["1", "One"],
      [ch(0x1f600), "Emoji: Grinning Face"],
      [ch(0x80), "Control"],
      [ch(0xf6), "Latin Small Letter O With Diaeresis"],
    ];
    const input = Object.fromEntries(entries);
    const order = [ch(0x0d), "1", ch(0x80), ch(0xf6), ch(0x20ac), ch(0x1f600), ch(0xfb33)];
    const expected =
      "{" + order.map((k) => JSON.stringify(k) + ":" + JSON.stringify(input[k])).join(",") + "}";
    expect(canonicalJson(input)).toBe(expected);
  });

  it("writes nested values without whitespace and -0 as 0", () => {
    expect(canonicalJson({ b: [1, { d: 2, c: -0 }], a: "x" })).toBe('{"a":"x","b":[1,{"c":0,"d":2}]}');
  });

  it("canonical_json_rejects_non_finite_and_undefined", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => canonicalJson({ a: undefined })).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
    expect(() => canonicalJson(10n)).toThrow(TypeError);
    expect(() => canonicalJson(() => 1)).toThrow(TypeError);
    expect(() => canonicalJson(new Date(0))).toThrow(TypeError);
    expect(() => canonicalJson(String.fromCharCode(0xd800))).toThrow(TypeError);
    expect(() => canonicalJson({ [String.fromCharCode(0xdc00)]: 1 })).toThrow(TypeError);
  });
});
