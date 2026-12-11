import { resolve } from "node:path";

import { loadBlueprint, type Deployment } from "@clearshade/cardano";
import { describe, expect, it } from "vitest";

import {
  checkFrozen,
  depositScript,
  emptyDeployment,
  FrozenValidatorError,
  parseOnly,
  registryScript,
  TITLE_NOT_DEPLOYED_HERE,
} from "../src/lib/deploy-plan.js";
import { ROOT } from "../src/lib/env.js";
import { gitIgnores } from "../src/lib/keys.js";

const blueprint = loadBlueprint(resolve(ROOT, "contracts/cardano/plutus.json"));
const seed = { txHash: "5e".repeat(32), outputIndex: 0 };

/** A deployment file as the deploy script would write it for this blueprint. */
function deployed(): Deployment {
  const registry = registryScript(blueprint, seed);
  const deposit = depositScript(blueprint, registry.hash);
  const ref = { txHash: "ab".repeat(32), outputIndex: 0 };
  return {
    ...emptyDeployment("devnet", blueprint),
    registry: {
      seed,
      scriptHash: registry.hash,
      policyId: registry.hash,
      address: `addr_test1w${"q".repeat(53)}`,
      assetName: "7265676973747279",
      blueprintHash: registry.blueprintHash,
      bootstrapTx: "cd".repeat(32),
      referenceScript: ref,
    },
    deposit: {
      params: [registry.hash],
      scriptHash: deposit.hash,
      policyId: deposit.hash,
      assetName: "745553442d44",
      blueprintHash: deposit.blueprintHash,
      referenceScript: ref,
    },
  };
}

describe("the .keys guard", () => {
  it("finds .keys/<network>/ ignored by git", () => {
    expect(gitIgnores(".keys/preprod/probe")).toBe(true);
    expect(gitIgnores(".keys/devnet/probe")).toBe(true);
  });

  it("finds an ordinary folder not ignored", () => {
    expect(gitIgnores("deployments/probe.json")).toBe(false);
  });
});

describe("the freeze check", () => {
  it("passes a deployment that matches plutus.json", () => {
    const result = checkFrozen(deployed(), blueprint, "devnet");
    expect(result.registry?.hash).toBe(deployed().registry?.policyId);
  });

  it("stops when the registry validator changed", () => {
    const changed = deployed();
    if (changed.registry) changed.registry.blueprintHash = "0".repeat(56);
    expect(() => checkFrozen(changed, blueprint, "devnet")).toThrow(FrozenValidatorError);
    expect(() => checkFrozen(changed, blueprint, "devnet")).toThrow(
      "validator changed since deployment; see the freeze rule in #26",
    );
  });

  it("stops when deposit no longer gives the recorded policy ID", () => {
    const changed = deployed();
    if (changed.deposit) changed.deposit.policyId = "0".repeat(56);
    expect(() => checkFrozen(changed, blueprint, "devnet")).toThrow(FrozenValidatorError);
  });

  it("stops when the build settings changed", () => {
    expect(() => checkFrozen({ ...deployed(), traceLevel: "compact" }, blueprint, "devnet")).toThrow(
      FrozenValidatorError,
    );
  });

  it("refuses a file for another network", () => {
    expect(() => checkFrozen(deployed(), blueprint, "preprod")).toThrow(/devnet, not preprod/);
  });
});

describe("the --only option", () => {
  it("means every component when it is absent", () => {
    expect(parseOnly(undefined)).toBeUndefined();
  });

  it("limits the run to registry or deposit", () => {
    expect(parseOnly("registry")).toBe("registry");
    expect(parseOnly("deposit")).toBe("deposit");
  });

  it.each(["", "Registry", "always_fail", "registry,deposit"])("refuses the name %j", (name) => {
    expect(() => parseOnly(name)).toThrow("--only must be registry, deposit or title");
  });

  it("refuses title with a message that is true: the validator is built, #26 deploys it", () => {
    expect(() => parseOnly("title")).toThrow(TITLE_NOT_DEPLOYED_HERE);
    expect(TITLE_NOT_DEPLOYED_HERE).toContain("is in plutus.json");
    expect(TITLE_NOT_DEPLOYED_HERE).toContain("#26");
    expect(TITLE_NOT_DEPLOYED_HERE).not.toMatch(/not in plutus\.json/);
    // What the message says about the blueprint holds.
    for (const handler of ["title.title.mint", "title.title.spend"])
      expect(blueprint.validators.some((validator) => validator.title === handler)).toBe(true);
  });
});
