// @vitest-environment node
import { describe, expect, it } from "vitest";

import { PublicDeployments } from "@/lib/chain/deployments";
import { publicDeployments } from "@/scripts/sync-deployments.mjs";

import * as f from "./chain-fixtures";

/** A deployment file in the shape the deploy script writes (#10), with the title not deployed yet. */
const deployed = {
  network: "preprod",
  networkId: 0,
  aiken: "1.1.24",
  traceLevel: "silent",
  alwaysFail: { scriptHash: "aa".repeat(28), address: f.OTHER_ADDRESS },
  registry: {
    seed: { txHash: "11".repeat(32), outputIndex: 0 },
    scriptHash: "bb".repeat(28),
    policyId: f.REGISTRY_POLICY,
    address: f.REGISTRY_ADDRESS,
    assetName: f.REGISTRY_NAME,
    blueprintHash: "cc".repeat(32),
    bootstrapTx: "22".repeat(32),
    referenceScript: { txHash: "33".repeat(32), outputIndex: 1 },
  },
  deposit: {
    params: ["dd".repeat(28)],
    scriptHash: "ee".repeat(28),
    policyId: f.DEPOSIT_POLICY,
    assetName: "745553442d44",
    referenceScript: { txHash: "44".repeat(32), outputIndex: 0 },
  },
  title: null,
};

describe("publicDeployments", () => {
  it("writes every part as null before anything is deployed", () => {
    expect(publicDeployments(undefined)).toEqual(f.NOTHING_DEPLOYED);
  });

  it("copies the public fields and nothing else", () => {
    const result = publicDeployments(deployed);
    expect(result).toEqual({
      network: "preprod",
      registry: { policyId: f.REGISTRY_POLICY, assetName: f.REGISTRY_NAME, address: f.REGISTRY_ADDRESS },
      title: null,
      deposit: { policyId: f.DEPOSIT_POLICY, assetName: "745553442d44" },
    });
    for (const left of ["seed", "bootstrapTx", "referenceScript", "params", "alwaysFail", "blueprintHash"])
      expect(JSON.stringify(result)).not.toContain(left);
  });

  it("copies the title once it is deployed", () => {
    const title = {
      scriptHash: "ff".repeat(28),
      policyId: f.TITLE_POLICY,
      address: f.TITLE_ADDRESS,
      params: [],
    };
    expect(publicDeployments({ ...deployed, title }).title).toEqual({
      policyId: f.TITLE_POLICY,
      address: f.TITLE_ADDRESS,
    });
  });

  it("writes what the app's own check accepts", () => {
    expect(PublicDeployments.parse(publicDeployments(deployed))).toBeTruthy();
    expect(PublicDeployments.parse(publicDeployments(undefined))).toBeTruthy();
    expect(PublicDeployments.parse(f.DEPLOYED)).toBeTruthy();
  });

  it.each<[string, unknown, RegExp]>([
    ["a mainnet file", { ...deployed, network: "mainnet", networkId: 1 }, /network/],
    ["a mismatched network ID", { ...deployed, networkId: 1 }, /network/],
    [
      "a mainnet address",
      { ...deployed, registry: { ...deployed.registry, address: "addr1w" + "q".repeat(52) } },
      /registry\.address/,
    ],
    [
      "a policy ID of the wrong length",
      { ...deployed, deposit: { ...deployed.deposit, policyId: "abcd" } },
      /deposit\.policyId/,
    ],
    [
      "a missing asset name",
      { ...deployed, registry: { ...deployed.registry, assetName: undefined } },
      /registry\.assetName/,
    ],
    ["a file that is not an object", ["preprod"], /JSON object/],
  ])("stops for %s", (_name, source, message) => {
    expect(() => publicDeployments(source)).toThrow(message);
  });
});

describe("the app's check on the generated file", () => {
  it.each<[string, unknown]>([
    ["another network", { ...f.DEPLOYED, network: "mainnet" }],
    [
      "a mainnet title address",
      { ...f.DEPLOYED, title: { policyId: f.TITLE_POLICY, address: "addr1w" + "q".repeat(52) } },
    ],
    ["a field that was not meant to be copied", { ...f.DEPLOYED, bootstrapTx: "22".repeat(32) }],
  ])("refuses %s", (_name, value) => {
    expect(PublicDeployments.safeParse(value).success).toBe(false);
  });
});
