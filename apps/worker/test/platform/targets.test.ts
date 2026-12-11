import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { applyScript, bytes, deploymentPath, loadBlueprint } from "@clearshade/cardano";
import { afterAll, describe, expect, it } from "vitest";

import { loadTargets } from "../../src/indexer/targets.js";

/*
 * The deployment file in its states. The real file (deployments/preprod.json) is only read. The
 * other states are copies made here, in a temporary folder: one with no `title` entry (the file
 * before the title validator was deployed), and ones with a `title` entry worked out from
 * plutus.json or made wrong on purpose. They are test fixtures and record no real deployment.
 */
const folder = mkdtempSync(join(tmpdir(), "cs-worker-deployment-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

type DeploymentFile = {
  registry: { policyId: string; address: string };
  deposit: { policyId: string };
  title: unknown;
};
const real = JSON.parse(readFileSync(deploymentPath("preprod"), "utf8")) as DeploymentFile;

function fixture(name: string, title: unknown): string {
  const path = join(folder, name);
  writeFileSync(path, JSON.stringify({ ...real, title }));
  return path;
}

// Applying parameters with Mesh takes a few seconds the first time.
describe("what the indexer looks for, from the deployment file", { timeout: 60_000 }, () => {
  it("the committed file: the registry, and the title validator exactly as it is recorded", () => {
    const targets = loadTargets("preprod");
    expect(targets.registry).toEqual({
      policyId: real.registry.policyId,
      assetName: "7265676973747279",
      address: real.registry.address,
    });
    if (real.title === null) {
      expect(targets.title).toBeNull();
      return;
    }
    const recorded = real.title as { policyId: string; address: string };
    expect(targets.title?.policyId).toBe(recorded.policyId);
    expect(targets.title?.address).toBe(recorded.address);
  });

  it("a file with no title validator: the registry only", () => {
    const targets = loadTargets("preprod", { deployment: fixture("no-title.json", null) });
    expect(targets).toEqual({
      network: "preprod",
      registry: {
        policyId: real.registry.policyId,
        assetName: "7265676973747279",
        address: real.registry.address,
      },
      title: null,
    });
  });

  it("with the title validator recorded: its policy and its enterprise address, worked out from plutus.json", () => {
    const script = applyScript(loadBlueprint(), "title", [
      bytes(real.registry.policyId),
      bytes(real.deposit.policyId),
    ]);
    const deployment = fixture("with-title.json", {
      params: [real.registry.policyId, real.deposit.policyId],
      scriptHash: script.hash,
      policyId: script.hash,
    });
    const targets = loadTargets("preprod", { deployment });
    expect(targets.title?.policyId).toBe(script.hash);
    expect(targets.title?.address).toMatch(/^addr_test1w[02-9ac-hj-np-z]{50,60}$/);
    expect(targets.registry?.policyId).toBe(real.registry.policyId);
    // The real file was not touched.
    expect(JSON.parse(readFileSync(deploymentPath("preprod"), "utf8"))).toEqual(real);
  });

  it("refuses a file whose title entry does not match plutus.json: the worker does not start on it", () => {
    const deployment = fixture("wrong-title.json", {
      params: [real.registry.policyId, real.deposit.policyId],
      scriptHash: "00".repeat(28),
    });
    expect(() => loadTargets("preprod", { deployment })).toThrow(/does not match plutus\.json/);
    const swapped = fixture("swapped-params.json", {
      params: [real.deposit.policyId, real.registry.policyId],
      scriptHash: "00".repeat(28),
    });
    expect(() => loadTargets("preprod", { deployment: swapped })).toThrow(/does not match plutus\.json/);
  });
});
