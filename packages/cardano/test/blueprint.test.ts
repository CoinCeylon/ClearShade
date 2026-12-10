import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  applyScript,
  BlueprintError,
  bytes,
  loadBlueprint,
  outputReference,
  parseBlueprint,
  scriptAddress,
} from "../src/index.js";

const plutusJson = resolve(fileURLToPath(import.meta.url), "../../../../contracts/cardano/plutus.json");
const blueprint = loadBlueprint(plutusJson);

const seed = outputReference(`5eed${"0".repeat(60)}`, 0);

describe("blueprint", () => {
  it("gives a script without parameters the hash plutus.json records", () => {
    const alwaysFail = applyScript(blueprint, "always_fail.always_fail.spend");
    expect(alwaysFail.hash).toBe(alwaysFail.blueprintHash);
  });

  it("gives the same hash when the same parameters are applied twice", () => {
    const first = applyScript(blueprint, "registry.registry.mint", [seed]);
    const second = applyScript(blueprint, "registry.registry.mint", [seed]);
    expect(first).toEqual(second);
    expect(first.hash).not.toBe(first.blueprintHash);
  });

  it("gives a different policy for a different seed", () => {
    const other = outputReference(`5eed${"0".repeat(60)}`, 1);
    expect(applyScript(blueprint, "registry.registry.mint", [other]).hash).not.toBe(
      applyScript(blueprint, "registry.registry.mint", [seed]).hash,
    );
  });

  it("applies the registry policy ID to deposit", () => {
    const registry = applyScript(blueprint, "registry.registry.mint", [seed]);
    const deposit = applyScript(blueprint, "deposit.deposit.mint", [bytes(registry.hash)]);
    expect(deposit.hash).toMatch(/^[0-9a-f]{56}$/);
    expect(deposit.blueprintHash).toBe(
      blueprint.validators.find((entry) => entry.title === "deposit.deposit.mint")?.hash,
    );
  });

  it("gives a test-network enterprise script address", () => {
    const { code } = applyScript(blueprint, "always_fail.always_fail.spend");
    // Header byte 0x70: enterprise address, script payment credential, network 0.
    expect(scriptAddress(code, 0)).toMatch(/^addr_test1w[02-9ac-hj-np-z]{52}$/);
  });

  it("refuses an unknown validator", () => {
    expect(() => applyScript(blueprint, "missing.missing.mint")).toThrow(BlueprintError);
  });

  it("refuses a blueprint from another compiler version or Plutus version", () => {
    const preamble = { plutusVersion: "v3", compiler: { name: "Aiken", version: "v1.1.21+abc" } };
    expect(() => parseBlueprint({ preamble, validators: [] })).toThrow(/Aiken 1\.1\.24/);
    expect(() => parseBlueprint({ preamble: { ...preamble, plutusVersion: "v2" }, validators: [] })).toThrow(
      BlueprintError,
    );
  });
});
