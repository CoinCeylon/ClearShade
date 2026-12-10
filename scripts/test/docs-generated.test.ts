import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseDeployment } from "@clearshade/cardano";
import { PROBLEM_TYPES } from "@clearshade/shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { DocBlueprintSchema, LOOPHOLE_RULES, namedLoopholeTests } from "../src/docs/contracts.js";
import { generateDocs, PATHS, readInputs, type DocInputs } from "../src/docs/generate.js";
import { generatedBlocks } from "../src/docs/markers.js";
import { ROOT } from "../src/lib/env.js";
import { fixtureOpenApi } from "./docs-fixtures.js";

/* The committed documents against the files they are generated from (#52). */

const inputs = readInputs(ROOT);
const block = (document: string, name: string) => {
  const match = new RegExp(
    `<!-- BEGIN GENERATED: ${name} -->\\n([\\s\\S]*?)<!-- END GENERATED: ${name} -->`,
  ).exec(document);
  if (!match?.[1]) throw new Error(`No generated block "${name}".`);
  return match[1];
};

describe("the committed documents", () => {
  it("are up to date: generating them again changes nothing", () => {
    const generated = generateDocs(inputs);
    expect(generated.contracts).toBe(inputs.contracts);
    expect(generated.api).toBe(inputs.api);
    expect(generated.readme).toBe(inputs.readme);
  });

  it("come out the same when generated from their own output", () => {
    const once = generateDocs(inputs);
    expect(generateDocs({ ...inputs, ...once })).toEqual(once);
  });

  it("have the blocks the generator fills, and no other", () => {
    expect(generatedBlocks(inputs.contracts)).toEqual([
      "deployed",
      "blueprint",
      "tests",
      "midnight-deployed",
    ]);
    expect(generatedBlocks(inputs.api)).toEqual(["problem-types", "platform", "bank-node"]);
    expect(generatedBlocks(inputs.readme)).toEqual(["deployed-contracts", "demo-run"]);
  });
});

describe("docs/CONTRACTS.md", () => {
  const deployment = parseDeployment(JSON.parse(readFileSync(resolve(ROOT, PATHS.deployment), "utf8")));
  const deployed = block(inputs.contracts, "deployed");

  it("shows the hashes, policy IDs and addresses of the deployment file", () => {
    const { alwaysFail, registry, deposit } = deployment;
    if (!registry || !deposit)
      throw new Error("The Preprod deployment has no registry or no deposit policy.");
    for (const value of [
      alwaysFail.scriptHash,
      alwaysFail.address,
      registry.scriptHash,
      registry.policyId,
      registry.address,
      registry.seed.txHash,
      registry.bootstrapTx,
      registry.referenceScript.txHash,
      deposit.scriptHash,
      deposit.policyId,
      deposit.referenceScript.txHash,
    ])
      expect(deployed).toContain(value);
  });

  it("shows no 28-byte hash in the deployed table that the deployment file does not hold", () => {
    const file = readFileSync(resolve(ROOT, PATHS.deployment), "utf8");
    const hashes = new Set(deployed.match(/\b[0-9a-f]{56}\b/g));
    expect(hashes.size).toBeGreaterThan(0);
    for (const hash of hashes) expect(file).toContain(hash);
  });

  it("keeps the blueprint's hashes of parameterised validators out of the deployed table", () => {
    const { registry, deposit } = deployment;
    for (const hash of [registry?.blueprintHash, deposit?.blueprintHash]) {
      expect(hash).toMatch(/^[0-9a-f]{56}$/);
      expect(deployed).not.toContain(hash);
    }
  });

  it("lists every named test of DESIGN §5.7 in the tests table, each with a rule", () => {
    const named = namedLoopholeTests(inputs.design);
    expect(named.length).toBeGreaterThanOrEqual(22);
    const tests = block(inputs.contracts, "tests");
    for (const name of named) {
      expect(tests).toContain(`| \`${name}\` |`);
      expect(LOOPHOLE_RULES[name], name).toBeDefined();
    }
    expect(Object.keys(LOOPHOLE_RULES).filter((name) => !named.includes(name))).toEqual([]);
  });

  it("says the title validator is not deployed for as long as the deployment file has none", () => {
    expect(deployed.includes("| `title` | Not deployed yet |")).toBe(deployment.title === null);
  });
});

describe("README.md", () => {
  const deployment = parseDeployment(JSON.parse(readFileSync(resolve(ROOT, PATHS.deployment), "utf8")));
  const deployed = block(inputs.readme, "deployed-contracts");

  it("shows the policy IDs and the registry address of the deployment file", () => {
    const { registry, deposit } = deployment;
    if (!registry || !deposit)
      throw new Error("The Preprod deployment has no registry or no deposit policy.");
    for (const value of [registry.policyId, registry.address, deposit.policyId])
      expect(deployed).toContain(value);
  });

  it("shows no 28-byte hash and no address that the deployment file does not hold", () => {
    const file = readFileSync(resolve(ROOT, PATHS.deployment), "utf8");
    const values = new Set(deployed.match(/\b(?:[0-9a-f]{56}|addr_test1[0-9a-z]+)\b/g));
    expect(values.size).toBeGreaterThan(0);
    for (const value of values) expect(file).toContain(value);
  });

  it("says a contract is not deployed for as long as its deployment file has none", () => {
    expect(deployed.includes("| Title | Cardano Preprod | Not deployed yet |")).toBe(
      deployment.title === null,
    );
    expect(deployed.includes("| Financing registry | Midnight Preview | — | Not deployed yet |")).toBe(
      inputs.midnight === null,
    );
  });

  it("lists no demo transaction for as long as the final run is not written down", () => {
    const run = block(inputs.readme, "demo-run");
    expect(run.includes("The final run has not happened yet.")).toBe(inputs.demoRun === null);
    if (inputs.demoRun === null) expect(run).not.toMatch(/[0-9a-f]{64}/);
  });

  it("names only test networks in its generated blocks", () => {
    for (const name of ["deployed-contracts", "demo-run"])
      expect(block(inputs.readme, name)).not.toMatch(/mainnet|https:\/\/cardanoscan\.io/i);
  });
});

describe("docs/API.md", () => {
  it("lists every problem type of the shared schemas", () => {
    const types = block(inputs.api, "problem-types");
    for (const type of Object.values(PROBLEM_TYPES)) expect(types).toContain(`| \`${type}\` |`);
    expect(types).toContain(`${Object.keys(PROBLEM_TYPES).length} types.`);
  });
});

describe("readInputs", () => {
  /** A project with only the files the generator needs, in a temporary directory. */
  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "clearshade-docs-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(resolve(root, path)), { recursive: true });
      writeFileSync(resolve(root, path), text);
    }
    return root;
  }
  const required = {
    "docs/CONTRACTS.md": "contracts",
    "docs/API.md": "api",
    "README.md": "readme",
    "docs/DESIGN.md": "design",
    "contracts/cardano/plutus.json": '{"blueprint":true}',
    "deployments/preprod.json": '{"deployment":true}',
    "contracts/cardano/validators/b.ak": "test b() {}",
    "contracts/cardano/validators/notes.md": "test not_aiken() {}",
    "contracts/cardano/lib/demo/tests/a.ak": "test a() {}",
    "contracts/cardano/lib/demo/a.ak.bak": "test backup() {}",
  };

  it("reads the documents, the JSON files and only the Aiken sources, and null for a missing optional file", () => {
    const root = project(required);
    try {
      expect(readInputs(root)).toEqual({
        contracts: "contracts",
        api: "api",
        readme: "readme",
        design: "design",
        blueprint: { blueprint: true },
        deployment: { deployment: true },
        midnight: null,
        platformApi: null,
        bankNodeApi: null,
        aiken: [
          { path: "contracts/cardano/lib/demo/tests/a.ak", text: "test a() {}" },
          { path: "contracts/cardano/validators/b.ak", text: "test b() {}" },
        ],
        problemTypes: Object.values(PROBLEM_TYPES),
        demoRun: null,
      });
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("reads each optional file from its own path once it exists", () => {
    const root = project({
      ...required,
      "deployments/midnight-preview.json": '{"file":"midnight"}',
      "docs/openapi/platform.json": '{"file":"platform"}',
      "docs/openapi/bank-node.json": '{"file":"bank-node"}',
      "docs/demo-run.json": '{"file":"demo-run"}',
    });
    try {
      const read = readInputs(root);
      expect(read.midnight).toEqual({ file: "midnight" });
      expect(read.platformApi).toEqual({ file: "platform" });
      expect(read.bankNodeApi).toEqual({ file: "bank-node" });
      expect(read.demoRun).toEqual({ file: "demo-run" });
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("fails when a required file is missing", () => {
    const root = project(
      Object.fromEntries(Object.entries(required).filter(([path]) => path !== "docs/DESIGN.md")),
    );
    try {
      expect(() => readInputs(root)).toThrow(/DESIGN\.md/);
    } finally {
      rmSync(root, { recursive: true });
    }
  });
});

describe("generateDocs", () => {
  const withApis = (platformApi: unknown, bankNodeApi: unknown): DocInputs => ({
    ...inputs,
    platformApi,
    bankNodeApi,
  });

  it("says an API is not exported while its OpenAPI document is missing", () => {
    const { api } = generateDocs(withApis(null, null));
    expect(block(api, "platform")).toBe(
      "\nNot exported yet: `docs/openapi/platform.json` does not exist. When it does, `pnpm docs:gen` renders it here.\n\n",
    );
    expect(block(api, "bank-node")).toBe(
      "\nNot exported yet: `docs/openapi/bank-node.json` does not exist. When it does, `pnpm docs:gen` renders it here.\n\n",
    );
  });

  it("renders each OpenAPI document into its own block", () => {
    const bank = { openapi: "3.1.0", info: { title: "Bank node", version: "0.2.0" }, paths: {} };
    const { api } = generateDocs(withApis(fixtureOpenApi(), bank));
    expect(block(api, "platform")).toContain("From `docs/openapi/platform.json`: Demo API 0.1.0");
    expect(block(api, "platform")).toContain("#### `GET /v1/titles`");
    expect(block(api, "bank-node")).toContain("From `docs/openapi/bank-node.json`: Bank node 0.2.0");
    expect(block(api, "bank-node")).not.toContain("/v1/titles");

    const one = generateDocs(withApis(null, bank)).api;
    expect(block(one, "platform")).toContain("Not exported yet");
    expect(block(one, "bank-node")).toContain("Bank node 0.2.0");
  });

  it("renders the Midnight deployment once its file exists", () => {
    const { contracts } = generateDocs({ ...inputs, midnight: { contractAddress: "0200abcd" } });
    expect(block(contracts, "midnight-deployed")).toContain(
      "From `deployments/midnight-preview.json`:\n\n| Field | Value |\n| --- | --- |\n| `contractAddress` | `0200abcd` |",
    );
  });

  it("puts both chains' deployments and the final run into the README", () => {
    const tx = "a1".repeat(32);
    const { readme } = generateDocs({
      ...inputs,
      midnight: { contractAddress: "0200abcd" },
      demoRun: {
        date: "2026-12-12",
        validators: "validators-v1",
        steps: [{ step: "Issue", chain: "cardano", tx }],
      },
    });
    expect(block(readme, "deployed-contracts")).toContain(
      "| Financing registry | Midnight Preview | — | `0200abcd` |",
    );
    expect(block(readme, "demo-run")).toContain(
      "From `docs/demo-run.json`: the run of 2026-12-12, on the validators tagged `validators-v1`.",
    );
    expect(block(readme, "demo-run")).toContain(
      `| 1 | Issue | Cardano Preprod | [\`${tx}\`](https://preprod.cardanoscan.io/transaction/${tx}) |`,
    );
    // The hand-written text around the blocks is not touched.
    const outside = (text: string) =>
      text.replace(/<!-- BEGIN GENERATED[\s\S]*?<!-- END GENERATED: [a-z-]+ -->/g, "");
    expect(outside(readme)).toBe(outside(inputs.readme));
  });

  it("refuses a final run that is not in the expected form, and writes nothing", () => {
    expect(() => generateDocs({ ...inputs, demoRun: { steps: [] } })).toThrow();
  });

  it("refuses a blueprint with a hash that is not a script hash", () => {
    const blueprint = DocBlueprintSchema.parse(inputs.blueprint);
    const validators = blueprint.validators.map((validator) => ({ ...validator, hash: "not-a-hash" }));
    expect(() => generateDocs({ ...inputs, blueprint: { ...blueprint, validators } })).toThrow(/hash/);
  });

  it("refuses a deployment file for a network that is not a test network", () => {
    const deployment = z.record(z.string(), z.unknown()).parse(inputs.deployment);
    expect(() => generateDocs({ ...inputs, deployment })).not.toThrow();
    expect(() => generateDocs({ ...inputs, deployment: { ...deployment, network: "mainnet" } })).toThrow(
      /network/,
    );
  });

  it("reads Aiken sources with the same paths on every machine", () => {
    expect(inputs.aiken.length).toBeGreaterThan(0);
    for (const source of inputs.aiken) {
      expect(source.path).toMatch(/^contracts\/cardano\/(lib|validators)\/[a-z0-9_/]+\.ak$/);
      expect(source.text.length).toBeGreaterThan(0);
    }
    expect(inputs.aiken.map((source) => source.path)).toContain("contracts/cardano/validators/registry.ak");
    expect(inputs.aiken.map((source) => source.path)).toContain(
      "contracts/cardano/lib/clearshade/tests/registry.ak",
    );
  });
});
