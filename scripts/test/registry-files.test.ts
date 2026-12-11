import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ROOT } from "../src/lib/env.js";
import { gitIgnores } from "../src/lib/keys.js";
import {
  deploymentPath,
  managedInfo,
  deploymentRecord,
  managedProblems,
  readDeployment,
  writeDeployment,
  type MidnightDeployment,
} from "../src/lib/registry-files.js";

const MANAGED = resolve(ROOT, "contracts/midnight/managed/financing_registry");
const isProverKey = (path: string) => path.endsWith(".prover");
/** Every circuit of the contract (#12, #27), in the order the manifest sorts them. */
const CIRCUITS = ["addMember", "registerClaim", "releaseClaim", "removeMember", "renewClaim"];

const RECORD: MidnightDeployment = {
  network: "undeployed",
  contractAddress: "0200placeholder",
  deployTx: "00placeholder",
  deployBlock: 12,
  deployedAt: "2026-12-10T12:00:00.000Z",
  toolchain: "0.37.0",
  languageVersion: "0.29.0",
  blockTimeUnit: "seconds",
  maxClaimLife: 31_536_000,
  memberCount: 2,
};

describe("the committed compiled contract", () => {
  it("is what the pinned toolchain wrote: compiler 0.37.0, language 0.29, runtime 0.22.0", () => {
    expect(managedInfo(MANAGED)).toEqual({
      toolchain: "0.37.0",
      languageVersion: "0.29.0",
      runtimeVersion: "0.22.0",
    });
  });

  it("matches its manifest byte for byte, the prover keys aside", () => {
    expect(managedProblems(MANAGED, isProverKey)).toEqual([]);
  });

  it("keeps the prover keys out of git and everything else in", () => {
    for (const circuit of CIRCUITS) {
      const keys = `contracts/midnight/managed/financing_registry/keys/${circuit}`;
      expect(gitIgnores(`${keys}.prover`)).toBe(true);
      expect(gitIgnores(`${keys}.verifier`)).toBe(false);
      expect(existsSync(resolve(ROOT, `${keys}.verifier`))).toBe(true);
      expect(gitIgnores(`contracts/midnight/managed/financing_registry/zkir/${circuit}.bzkir`)).toBe(false);
    }
    expect(gitIgnores("contracts/midnight/managed/financing_registry/contract/index.js")).toBe(false);
  });

  it("carries a verifier key hash for every circuit, the same as in the manifest", async () => {
    const compiled = (await import(join(MANAGED, "contract/index.js"))) as {
      expectedVk: Record<string, string>;
    };
    const manifest = JSON.parse(readFileSync(join(MANAGED, "compiler/contract-manifest.json"), "utf8")) as {
      keys: Record<string, { hash: string }>;
    };
    expect(Object.keys(compiled.expectedVk).sort()).toEqual(CIRCUITS);
    for (const [circuit, hash] of Object.entries(compiled.expectedVk))
      expect(manifest.keys[`${circuit}.verifier`]?.hash).toBe(hash);
  });
});

describe("managedProblems", () => {
  let dir: string;
  const sha = (content: string) => createHash("sha256").update(content).digest("hex");
  const entry = (content: string) => ({ type: "file", size: Buffer.byteLength(content), hash: sha(content) });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "managed-"));
    for (const folder of ["compiler", "keys", "zkir"]) mkdirSync(join(dir, folder));
    writeFileSync(join(dir, "keys/a.prover"), "prover-bytes");
    writeFileSync(join(dir, "keys/a.verifier"), "verifier-bytes");
    writeFileSync(join(dir, "zkir/a.bzkir"), "circuit-bytes");
    writeFileSync(
      join(dir, "compiler/contract-manifest.json"),
      JSON.stringify({
        "manifest-version": "1",
        "compiler-version": "0.37.0",
        "language-version": "0.29.0",
        "runtime-version": "0.22.0",
        keys: { type: "directory", "a.prover": entry("prover-bytes"), "a.verifier": entry("verifier-bytes") },
        zkir: { type: "directory", "a.bzkir": entry("circuit-bytes") },
      }),
    );
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("finds nothing wrong with a folder that matches its manifest", () => {
    expect(managedProblems(dir)).toEqual([]);
  });

  it("names a missing file", () => {
    rmSync(join(dir, "keys/a.prover"));
    expect(managedProblems(dir)).toEqual(["keys/a.prover is missing"]);
    expect(managedProblems(dir, isProverKey)).toEqual([]);
  });

  it("names a file of another size", () => {
    writeFileSync(join(dir, "keys/a.verifier"), "verifier-bytes-and-more");
    expect(managedProblems(dir)).toEqual(["keys/a.verifier is 23 bytes, the manifest says 14"]);
  });

  it("names a file whose content changed but whose size did not", () => {
    writeFileSync(join(dir, "zkir/a.bzkir"), "circuit-BYTES");
    expect(managedProblems(dir)).toEqual(["zkir/a.bzkir differs from the manifest (SHA-256)"]);
  });

  it("does not pass a folder with no manifest, or a manifest that lists nothing", () => {
    writeFileSync(join(dir, "compiler/contract-manifest.json"), JSON.stringify({ "manifest-version": "1" }));
    expect(managedProblems(dir)).toEqual(["the manifest lists no files"]);
    rmSync(join(dir, "compiler/contract-manifest.json"));
    expect(managedProblems(dir)).toEqual([`compiler/contract-manifest.json is missing from ${dir}`]);
  });
});

describe("the Midnight deployment record", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "midnight-deployment-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is written to deployments/midnight-<network>.json and read back", () => {
    expect(readDeployment("undeployed", root)).toBeUndefined();
    const path = writeDeployment(RECORD, root);
    expect(path).toBe(join(root, "deployments/midnight-undeployed.json"));
    expect(path).toBe(deploymentPath("undeployed", root));
    expect(readDeployment("undeployed", root)).toEqual(RECORD);
    expect(readFileSync(path, "utf8").endsWith("}\n")).toBe(true);
  });

  it("refuses a malformed record, when writing and when reading", () => {
    expect(() => writeDeployment({ ...RECORD, contractAddress: "" }, root)).toThrow();
    expect(() => writeDeployment({ ...RECORD, maxClaimLife: 0 }, root)).toThrow();
    expect(() => writeDeployment({ ...RECORD, blockTimeUnit: "milliseconds" } as never, root)).toThrow();
    expect(existsSync(deploymentPath("undeployed", root))).toBe(false);

    mkdirSync(join(root, "deployments"));
    writeFileSync(deploymentPath("undeployed", root), JSON.stringify({ ...RECORD, extra: true }));
    expect(() => readDeployment("undeployed", root)).toThrow(/not a valid deployment record/);
    writeFileSync(deploymentPath("undeployed", root), JSON.stringify({ ...RECORD, network: "preview" }));
    expect(() => readDeployment("undeployed", root)).toThrow(/records a deployment on preview/);
  });

  it("keeps a recorded contract's own facts, and takes a new contract's from this run", () => {
    const built = { toolchain: "0.37.0", languageVersion: "0.29.0" };
    const now = new Date("2026-12-12T09:30:00.000Z");
    const result = {
      contractAddress: "0200placeholder",
      deployTx: "00placeholder",
      deployBlock: 12,
      deployed: false,
      maxClaimLife: 31_536_000n,
      memberCount: 3,
    };
    const previous = { ...RECORD, network: "preview" as const };

    // The same address: when and with what it was deployed stay; the member count follows.
    expect(
      deploymentRecord({
        network: "preview",
        result,
        built: { toolchain: "9.9.9", languageVersion: "9.9.9" },
        previous,
        now,
      }),
    ).toEqual({ ...previous, memberCount: 3 });
    // No record, or one of another address: a deployment of now, with what this tree was built with.
    for (const earlier of [
      undefined,
      { ...previous, contractAddress: "0200another" },
      { ...previous, deployTx: "00another" },
    ])
      expect(deploymentRecord({ network: "preview", result, built, previous: earlier, now })).toEqual({
        network: "preview",
        contractAddress: "0200placeholder",
        deployTx: "00placeholder",
        deployBlock: 12,
        deployedAt: "2026-12-12T09:30:00.000Z",
        toolchain: "0.37.0",
        languageVersion: "0.29.0",
        blockTimeUnit: "seconds",
        maxClaimLife: 31_536_000,
        memberCount: 3,
      });
  });

  it("is git-ignored for the local network only", () => {
    expect(gitIgnores("deployments/midnight-undeployed.json")).toBe(true);
    // The Preview record of #27 is committed.
    expect(gitIgnores("deployments/midnight-preview.json")).toBe(false);
  });
});
