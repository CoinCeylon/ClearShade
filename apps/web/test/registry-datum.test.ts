// @vitest-environment node
import { describe, expect, it } from "vitest";

import { DatumError } from "@/lib/chain/plutus-json";
import { carrierLabel, decodeRegistryDatum } from "@/lib/chain/registry-datum";

import * as f from "./chain-fixtures";

describe("decodeRegistryDatum", () => {
  it("reads the registry the contract tests use", () => {
    expect(decodeRegistryDatum(f.registryData())).toEqual({
      version: 1,
      carriers: [{ key: f.CARRIER, codeHex: f.DEMO_CODE, code: "DEMO" }],
      banks: [f.LENDER, f.BANK_C],
      admins: f.ADMINS,
      threshold: 2,
    });
  });

  it("reads a registry that has been updated since it was deployed", () => {
    // Each update raises the version: Preprod held version 3 by December 2026.
    const datum = f.registryData() as { constructor: number; fields: unknown[] };
    const updated = { ...datum, fields: datum.fields.with(0, f.int(3)) };
    expect(decodeRegistryDatum(updated).version).toBe(3);
  });

  it("keeps carriers in the order they are stored", () => {
    const registry = decodeRegistryDatum(
      f.registryData([
        [f.BANK_C, "5a5a"],
        [f.CARRIER, f.DEMO_CODE],
      ]),
    );
    expect(registry.carriers.map((carrier) => carrier.code)).toEqual(["ZZ", "DEMO"]);
  });

  it("shows a code as text only when every byte is a plain printable character", () => {
    // 0x0a is a line break and 0x3c 0x62 0x3e is "<b>": text is shown, a control byte is not.
    const [plain, control, empty] = decodeRegistryDatum(
      f.registryData([
        [f.CARRIER, "3c623e"],
        [f.BANK_C, "440a"],
        [f.LENDER, ""],
      ]),
    ).carriers;
    expect(plain && carrierLabel(plain)).toBe("<b>");
    expect(control && carrierLabel(control)).toBe("0x440a");
    expect(empty && carrierLabel(empty)).toBe("0x");
  });

  const withFields = (change: (fields: unknown[]) => unknown[]) => {
    const datum = f.registryData() as { constructor: number; fields: unknown[] };
    return { ...datum, fields: change([...datum.fields]) };
  };

  it.each<[string, unknown]>([
    ["a wrong constructor", { ...(f.registryData() as object), constructor: 1 }],
    ["a field missing", withFields((all) => all.slice(0, 4))],
    ["a version of zero", withFields((all) => all.with(0, f.int(0)))],
    ["a negative version", withFields((all) => all.with(0, f.int(-1)))],
    ["carriers stored as a list", withFields((all) => all.with(1, f.list()))],
    ["a carrier key of the wrong length", f.registryData([[f.CARRIER.slice(2), f.DEMO_CODE]])],
    ["a bank that is not bytes", withFields((all) => all.with(2, f.list(f.int(1))))],
    ["a threshold of zero", withFields((all) => all.with(4, f.int(0)))],
    ["a threshold above the number of admins", withFields((all) => all.with(4, f.int(4)))],
    ["a map entry without a value", withFields((all) => all.with(1, { map: [{ k: f.bytes(f.CARRIER) }] }))],
  ])("refuses %s", (_name, datum) => {
    expect(() => decodeRegistryDatum(datum)).toThrow(DatumError);
  });
});
