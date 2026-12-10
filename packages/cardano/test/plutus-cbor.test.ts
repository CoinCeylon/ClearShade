import { core } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  bytes,
  constr,
  fromCbor,
  int,
  list,
  map,
  PlutusCborError,
  toCbor,
  type PlutusJson,
} from "../src/codecs/index.js";

/*
 * The CBOR rules on their own. That `toCbor` gives the bytes Aiken gives is the golden test's
 * work (the `golden_data_*` constants reach every rule); here are the rules spelt out one by one,
 * what `fromCbor` reads beyond what `toCbor` writes, and everything it refuses.
 */

describe("toCbor follows serialiseData", () => {
  it.each<[string, PlutusJson, string]>([
    ["constructor 0 with no fields", constr(0), "d87980"],
    ["constructor 6 (tag 127)", constr(6), "d87f80"],
    ["constructor 7 (tag 1280)", constr(7), "d9050080"],
    ["constructor 8 (tag 1281)", constr(8), "d9050180"],
    ["constructor 127 (tag 1400)", constr(127), "d9057880"],
    ["constructor 128 (tag 102)", constr(128), "d86682188080"],
    ["fields in an indefinite-length array", constr(0, [int(1), int(2)]), "d8799f0102ff"],
    ["an empty list", list([]), "80"],
    ["a list in an indefinite-length array", list([int(1)]), "9f01ff"],
    ["an empty map", map([]), "a0"],
    [
      "a map of definite length, in the order written",
      map([
        [int(2), int(0)],
        [int(1), int(0)],
      ]),
      "a202000100",
    ],
    ["empty bytes", bytes(""), "40"],
    ["64 bytes in one string", bytes("ab".repeat(64)), `5840${"ab".repeat(64)}`],
    ["65 bytes in chunks of 64", bytes("ab".repeat(65)), `5f5840${"ab".repeat(64)}41abff`],
    ["128 bytes in two chunks", bytes("ab".repeat(128)), `5f5840${"ab".repeat(64)}5840${"ab".repeat(64)}ff`],
    ["0", int(0), "00"],
    ["23", int(23), "17"],
    ["24", int(24), "1818"],
    ["-1", int(-1), "20"],
    ["-25", int(-25), "3818"],
    ["the largest 64-bit integer", int(2n ** 64n - 1n), "1bffffffffffffffff"],
    ["2^64, a big number", int(2n ** 64n), "c249010000000000000000"],
    ["-2^64", int(-(2n ** 64n)), "3bffffffffffffffff"],
    ["-2^64 - 1, a negative big number", int(-(2n ** 64n) - 1n), "c349010000000000000000"],
    ["a number given as a JavaScript number", int(1_797_465_600_000), "1b000001a2814c7000"],
  ])("%s", (_, data, hex) => {
    expect(toCbor(data)).toBe(hex);
    expect(toCbor(fromCbor(hex))).toBe(hex);
  });

  it("agrees with Mesh's serialiser where both follow the ledger", () => {
    const data = constr(1, [
      list([int(1), bytes("00")]),
      map([[bytes("01"), constr(0)]]),
      int(-5),
      constr(7, [int(2n ** 40n)]),
    ]);
    expect(core.fromJsonToPlutusData(data).toCbor()).toBe(toCbor(data));
  });

  it.each<[string, unknown]>([
    ["bytes of odd length", { bytes: "abc" }],
    ["bytes in upper case", { bytes: "AB" }],
    ["bytes that are not text", { bytes: 5 }],
    ["an integer that is not whole", { int: 1.5 }],
    ["an integer too large for a number", { int: 2 ** 60 }],
    ["an integer given as text", { int: "5" }],
    ["a negative constructor index", { constructor: -1, fields: [] }],
    ["a constructor without fields", { constructor: 0 }],
    ["a list that is not an array", { list: 5 }],
    ["a map that is not an array", { map: {} }],
    ["null", null],
    ["text", "d87980"],
    ["an empty object", {}],
    ["a field that is not Plutus data", { constructor: 0, fields: [5] }],
  ])("refuses %s", (_, data) => {
    expect(() => toCbor(data as PlutusJson)).toThrow(PlutusCborError);
  });

  it("refuses data nested too deep to be real", () => {
    let data: PlutusJson = int(0);
    for (let i = 0; i < 200; i++) data = list([data]);
    expect(() => toCbor(data)).toThrow(/nested more than 128 levels/);
  });
});

describe("fromCbor reads everything the ledger accepts", () => {
  it("gives integers as bigints and bytes in lower case", () => {
    expect(fromCbor("d8799f0142ABCDff")).toEqual({
      constructor: 0,
      fields: [{ int: 1n }, { bytes: "abcd" }],
    });
  });

  it.each<[string, string, PlutusJson]>([
    ["fields in a definite-length array", "d879820102", constr(0, [int(1n), int(2n)])],
    ["a list of definite length", "820102", list([int(1n), int(2n)])],
    ["an empty list of indefinite length", "9fff", list([])],
    ["a map of indefinite length", "bf0102ff", map([[int(1n), int(2n)]])],
    ["an integer written longer than it needs", "1800", int(0n)],
    ["an integer written in eight bytes", "1b0000000000000001", int(1n)],
    ["short bytes written in chunks", "5f41ab41cdff", bytes("abcd")],
    ["an empty indefinite-length byte string", "5fff", bytes("")],
    ["a big number that would fit an integer", "c24101", int(1n)],
    ["a big number of no bytes", "c240", int(0n)],
    ["a negative big number of no bytes", "c340", int(-1n)],
    ["a big number with leading zeros", "c243000001", int(1n)],
    ["tag 102 for a small constructor", "d866820080", constr(0)],
    ["tag 102 with fields of definite length", "d8668218808101", constr(128, [int(1n)])],
    ["a tag written longer than it needs", "d9007980", constr(0)],
  ])("%s", (_, hex, data) => {
    expect(fromCbor(hex)).toEqual(data);
  });

  it("reads the Preprod registry datum, as the deploy script wrote it", () => {
    const cbor =
      "d8799f01a1581c0a143aef9aab4ee2a5f926418ada25e3660fbc74604a5f30187969314444454d4f9f581c43cdeb7cd92cd45ac22b540ffe4b6fcdeaad2a11deade39b075651eeff9f581c72315a4b75bfe1c789b4327b8b6c51b3a8de472c2f171d457f647fc6581c102275bc47aa4e7e65ce512f6f1f7f215e506c84aa175a5e3d2abd0a581cb768a119f8a3617208bd052438aeee072e5765aa460d1478ea532d98ff02ff";
    expect(toCbor(fromCbor(cbor))).toBe(cbor);
  });
});

describe("fromCbor refuses what is not Plutus data", () => {
  it.each<[string, string, RegExp]>([
    ["nothing", "", /hexadecimal/],
    ["text that is not hexadecimal", "zz", /hexadecimal/],
    ["an odd number of digits", "d8798", /hexadecimal/],
    ["a second item after the first", "0000", /more data after the first item/],
    ["a constructor cut off after its tag", "d879", /ends too early/],
    ["an indefinite-length array with no end", "9f01", /ends too early/],
    ["bytes shorter than their length says", "58200102", /ends too early/],
    ["an array shorter than its length says", "8501", /ends too early/],
    ["an array that claims 2^64 - 1 elements", "9bffffffffffffffff", /ends too early/],
    ["a map shorter than its length says", "a10102a1", /more data|ends too early/],
    ["an integer cut off", "1b0000", /ends too early/],
    ["a text string", "6161", /not Plutus data/],
    ["true", "f5", /not Plutus data/],
    ["null", "f6", /not Plutus data/],
    ["a floating-point number", "f93c00", /not Plutus data/],
    ["a break outside any indefinite-length item", "ff", /not well-formed/],
    ["a reserved length", "1c", /not well-formed/],
    ["an indefinite-length integer", "1f", /not well-formed/],
    ["a tag that is not Plutus data", "d82a00", /tag 42 is not Plutus data/],
    ["tag 120, one below the constructors", "d87880", /tag 120/],
    ["tag 128, where a constructor 7 would be if tags ran on", "d88080", /tag 128/],
    ["tag 1401, one above the constructors", "d9057980", /tag 1401/],
    ["a constructor whose fields are not an array", "d87900", /fields must be an array/],
    ["tag 102 round something that is not a pair", "d86600", /tag 102/],
    ["tag 102 round three items", "d86683008000", /tag 102/],
    ["tag 102 with a negative index", "d866822080", /constructor index/],
    ["tag 102 with an index a number cannot hold", "d866821bffffffffffffffff80", /too large/],
    ["a big number round an integer", "c200", /big number/],
    ["a byte-string chunk that is an integer", "5f00ff", /chunk/],
    ["a byte-string chunk that is itself indefinite", "5f5fffff", /chunk/],
  ])("%s", (_, hex, reason) => {
    expect(() => fromCbor(hex)).toThrow(PlutusCborError);
    expect(() => fromCbor(hex)).toThrow(reason);
  });

  it("refuses data nested too deep, without exhausting the stack", () => {
    // 16 kB of nested arrays: what a hostile datum of the largest size could hold.
    expect(() => fromCbor("81".repeat(16_000) + "00")).toThrow(/nested more than 128 levels/);
    expect(() => fromCbor("9f".repeat(16_000))).toThrow(PlutusCborError);
    expect(() => fromCbor("d879".repeat(8_000))).toThrow(PlutusCborError);
  });

  it("accepts nesting at the limit", () => {
    expect(() => fromCbor("81".repeat(128) + "00")).not.toThrow();
    expect(() => fromCbor("81".repeat(129) + "00")).toThrow(PlutusCborError);
  });

  it("refuses a value that is not text", () => {
    expect(() => fromCbor(5 as unknown as string)).toThrow(PlutusCborError);
  });
});
