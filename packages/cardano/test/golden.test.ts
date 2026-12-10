import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { fromCbor, toCbor } from "../src/codecs/index.js";
import { goldenFixtures } from "./fixtures.js";

/*
 * The golden test (DESIGN §5.7): the TypeScript codecs give, byte for byte, what Aiken gives.
 *
 * The expected bytes are not written in this package. They are read from
 * contracts/cardano/lib/clearshade/golden.ak, where each `golden_<name>` constant is asserted by
 * an Aiken test against `cbor.serialise` of the Aiken value (`aiken check`, in CI's aiken job).
 * So one constant stands between the two languages: change a codec here, a type or a fixture
 * there, or the constant itself, and one side or the other fails.
 */

const goldenAk = fileURLToPath(
  new URL("../../../contracts/cardano/lib/clearshade/golden.ak", import.meta.url),
);
const source = readFileSync(goldenAk, "utf8");

/** `const golden_<name>: ByteArray = #"<hex>"`, wherever the formatter breaks the line. */
const constants = new Map(
  [...source.matchAll(/\bconst\s+golden_(\w+)\s*:\s*ByteArray\s*=\s*#"([0-9a-fA-F]*)"/g)].map((match) => [
    match[1] ?? "",
    (match[2] ?? "").toLowerCase(),
  ]),
);

/** The body of each `test golden_<name>_bytes() { … }`. */
const aikenTests = new Map(
  [...source.matchAll(/^test\s+golden_(\w+)_bytes\s*\(\s*\)\s*\{([^}]*)\}/gm)].map((match) => [
    match[1] ?? "",
    match[2] ?? "",
  ]),
);

describe("golden CBOR: TypeScript bytes equal Aiken bytes", () => {
  it("finds the constants in golden.ak", () => {
    expect(constants.size).toBeGreaterThanOrEqual(21);
    for (const hex of constants.values()) expect(hex).toMatch(/^(?:[0-9a-f]{2})+$/);
  });

  it("has a TypeScript fixture for every Aiken constant, and an Aiken constant for every fixture", () => {
    expect([...constants.keys()].sort()).toEqual(Object.keys(goldenFixtures).sort());
  });

  it("finds every constant asserted by an Aiken test of its own", () => {
    expect([...aikenTests.keys()].sort()).toEqual([...constants.keys()].sort());
    for (const [name, body] of aikenTests) {
      // The test compares something with this constant, and with no other.
      expect(body, name).toMatch(new RegExp(`==\\s*golden_${name}\\b`));
      expect(body.match(/\bgolden_\w+/g), name).toEqual([`golden_${name}`]);
      // All but the asset name (a hash) compare the CBOR that Aiken writes.
      expect(body, name).toContain("cbor.serialise(");
    }
  });

  it("covers every fixture the issue lists", () => {
    expect(Object.keys(goldenFixtures)).toEqual(
      expect.arrayContaining([
        "registry_datum",
        "title_active",
        "title_pledged",
        "title_listed_swap_unpledged",
        "title_listed_swap_pledged",
        "title_listed_bank_confirmed",
        "action_transfer",
        "action_pledge",
        "action_release_pledge",
        "action_enforce",
        "action_list",
        "action_cancel_listing",
        "action_buy",
        "action_confirm_release",
        "action_surrender",
        "mint_issue",
        "mint_retire",
        "registry_bootstrap",
        "registry_update",
        "seed",
        "title_asset_name",
      ]),
    );
  });

  describe.each(Object.entries(goldenFixtures))("%s", (name, fixture) => {
    const hex = constants.get(name);

    it("encodes to the bytes Aiken gives", () => {
      expect(hex).toBeDefined();
      expect(fixture.kind === "data" ? toCbor(fixture.encode()) : fixture.bytes()).toBe(hex);
    });

    if (fixture.kind === "data")
      it("decodes the bytes Aiken gives to the same value", () => {
        expect(fixture.decode(fromCbor(hex ?? ""))).toEqual(fixture.value);
      });
  });

  it("writes ConfirmRelease and Surrender with tags 1280 and 1281", () => {
    expect(constants.get("action_confirm_release")).toMatch(/^d90500/);
    expect(constants.get("action_surrender")).toBe("d9050180");
  });

  it("hashes the V3 output reference, with no wrapper round the transaction ID, for the asset name", () => {
    const seed = constants.get("seed") ?? "";
    expect(seed).toMatch(/^d8799f5820[0-9a-f]{64}00ff$/);
    expect(constants.get("mint_issue")).toBe(`d8799f${seed}ff`);
    expect(constants.get("title_asset_name")).toMatch(/^[0-9a-f]{64}$/);
  });
});
