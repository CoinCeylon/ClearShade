import { core } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeRegistryDatum,
  encodeRegistryDatum,
  registryDatumProblems,
  RegistryDatumError,
  type RegistryDatum,
} from "../src/index.js";

/** Public key hashes in the Preprod registry datum (deployments/preprod.json, #10). */
const CARRIER = "0a143aef9aab4ee2a5f926418ada25e3660fbc74604a5f3018796931";
const BANK_C = "43cdeb7cd92cd45ac22b540ffe4b6fcdeaad2a11deade39b075651ee";
const ADMIN_1 = "72315a4b75bfe1c789b4327b8b6c51b3a8de472c2f171d457f647fc6";
const ADMIN_2 = "102275bc47aa4e7e65ce512f6f1f7f215e506c84aa175a5e3d2abd0a";
const ADMIN_3 = "b768a119f8a3617208bd052438aeee072e5765aa460d1478ea532d98";

const key = (n: number) => n.toString(16).padStart(56, "0");

/** The registry of the Aiken fixtures (contracts/cardano/lib/clearshade/fixtures.ak). */
const valid: RegistryDatum = {
  version: 1,
  carriers: [{ keyHash: key(1), code: "DEMO" }],
  banks: [key(4), key(5)],
  admins: [key(0x11), key(0x12), key(0x13)],
  threshold: 2,
};

describe("registry datum codec", () => {
  it("encodes in the field order of RegistryDatum, with the carrier code as bytes", () => {
    expect(encodeRegistryDatum(valid)).toEqual({
      constructor: 0,
      fields: [
        { int: 1 },
        { map: [{ k: { bytes: key(1) }, v: { bytes: "44454d4f" } }] },
        { list: [{ bytes: key(4) }, { bytes: key(5) }] },
        { list: [{ bytes: key(0x11) }, { bytes: key(0x12) }, { bytes: key(0x13) }] },
        { int: 2 },
      ],
    });
  });

  it("decodes what it encodes", () => {
    expect(decodeRegistryDatum(encodeRegistryDatum(valid))).toEqual(valid);
  });

  it("decodes integers given as text, as some chain readers send them", () => {
    const data = encodeRegistryDatum(valid) as { fields: unknown[] };
    data.fields[0] = { int: "1" };
    expect(decodeRegistryDatum(data).version).toBe(1);
  });

  it("decodes the Preprod registry datum as Mesh reads it from CBOR (bigint tags and integers)", () => {
    const cbor =
      "d8799f01a1581c0a143aef9aab4ee2a5f926418ada25e3660fbc74604a5f30187969314444454d4f9f581c43cdeb7cd92cd45ac22b540ffe4b6fcdeaad2a11deade39b075651eeff9f581c72315a4b75bfe1c789b4327b8b6c51b3a8de472c2f171d457f647fc6581c102275bc47aa4e7e65ce512f6f1f7f215e506c84aa175a5e3d2abd0a581cb768a119f8a3617208bd052438aeee072e5765aa460d1478ea532d98ff02ff";
    const decoded = decodeRegistryDatum(core.fromPlutusDataToJson(core.deserializePlutusData(cbor)));
    expect(decoded).toEqual({
      version: 1,
      carriers: [{ keyHash: CARRIER, code: "DEMO" }],
      banks: [BANK_C],
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      threshold: 2,
    });
    // And the encoder writes the same bytes back.
    expect(core.fromJsonToPlutusData(encodeRegistryDatum(decoded)).toCbor()).toBe(cbor);
  });

  it("refuses data in another shape", () => {
    expect(() => decodeRegistryDatum({ constructor: 1, fields: [] })).toThrow();
    expect(() => decodeRegistryDatum({ fields: [] })).toThrow();
  });
});

describe("registry datum rules (mirror datum_valid in #8)", () => {
  it("accepts the fixture registry", () => {
    expect(registryDatumProblems(valid)).toEqual([]);
  });

  it.each<[string, Partial<RegistryDatum>]>([
    ["threshold 0", { threshold: 0 }],
    ["threshold above the admin count", { threshold: 4 }],
    ["a duplicate admin", { admins: [key(0x11), key(0x11), key(0x13)] }],
    ["a duplicate bank", { banks: [key(4), key(4)] }],
    [
      "a duplicate carrier key",
      {
        carriers: [
          { keyHash: key(1), code: "DEMO" },
          { keyHash: key(1), code: "MAEU" },
        ],
      },
    ],
    [
      "a duplicate carrier code",
      {
        carriers: [
          { keyHash: key(1), code: "DEMO" },
          { keyHash: key(2), code: "DEMO" },
        ],
      },
    ],
    ["an empty carrier code", { carriers: [{ keyHash: key(1), code: "" }] }],
    ["a lower-case carrier code", { carriers: [{ keyHash: key(1), code: "demo" }] }],
    ["a key hash of the wrong length", { banks: ["abcd"] }],
    ["version 0", { version: 0 }],
  ])("refuses %s", (_, change) => {
    const datum = { ...valid, ...change };
    expect(registryDatumProblems(datum)).not.toEqual([]);
    expect(() => encodeRegistryDatum(datum)).toThrow(RegistryDatumError);
  });

  it("accepts a threshold equal to the admin count", () => {
    expect(registryDatumProblems({ ...valid, threshold: 3 })).toEqual([]);
  });
});
