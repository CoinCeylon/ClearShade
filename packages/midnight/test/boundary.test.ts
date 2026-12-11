import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as readOnly from "../src/index.js";

/*
 * The platform may import `@clearshade/midnight`, and the platform must never hold a member
 * secret. So the read-only entry must not be able to reach the code that handles secrets: this
 * test follows every import from `src/index.ts` and fails if the witnesses, the private state,
 * the registry client, the Midnight.js transport or the wallet SDK come into reach.
 */

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = resolve(PACKAGE, "../..");
const CONTRACT = resolve(ROOT, "contracts/midnight");

/** Where a workspace import leads, as source. */
const WORKSPACE: Record<string, string> = {
  "@clearshade/financing-registry": resolve(CONTRACT, "src/index.ts"),
  "@clearshade/financing-registry/public": resolve(CONTRACT, "src/public.ts"),
  "@clearshade/financing-registry/simulator": resolve(CONTRACT, "src/test/simulator.ts"),
};

/** The module specifiers a source file loads at run time. Type-only statements load nothing. */
function runtimeImports(source: string): string[] {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: string[] = [];
  const statement = /\b(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']([^"']+)["']/g;
  for (const match of withoutComments.matchAll(statement)) if (!match[2]) found.push(match[4] ?? "");
  for (const match of withoutComments.matchAll(/\bimport\s*["']([^"']+)["']/g)) found.push(match[1] ?? "");
  for (const match of withoutComments.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g))
    found.push(match[1] ?? "");
  return found;
}

/** Every source file and every outside package reachable from `entry`. */
function reach(entry: string): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || files.has(file)) continue;
    files.add(file);
    // The compiled contract module is generated; it loads the Compact runtime and nothing else.
    if (file.split(sep).includes("managed")) {
      packages.add("@midnight-ntwrk/compact-runtime");
      continue;
    }
    for (const specifier of runtimeImports(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        const target = resolve(dirname(file), specifier);
        const asSource = target.replace(/\.js$/, ".ts");
        queue.push(existsSync(asSource) ? asSource : target);
      } else if (WORKSPACE[specifier]) {
        queue.push(WORKSPACE[specifier]);
      } else {
        packages.add(specifier);
      }
    }
  }
  return {
    // With forward slashes on every platform.
    files: [...files].map((file) => relative(ROOT, file).split(sep).join("/")).sort(),
    packages: [...packages].sort(),
  };
}

describe("the read-only entry", () => {
  const graph = reach(resolve(PACKAGE, "src/index.ts"));

  it("reaches the reader, the configuration, the errors and the contract's public part only", () => {
    expect(graph.files).toEqual([
      "contracts/midnight/managed/financing_registry/contract/index.js",
      "contracts/midnight/src/constants.ts",
      "contracts/midnight/src/errors.ts",
      "contracts/midnight/src/hex.ts",
      "contracts/midnight/src/managed-dir.ts",
      "contracts/midnight/src/public.ts",
      "contracts/midnight/src/witness-errors.ts",
      "packages/midnight/src/config.ts",
      "packages/midnight/src/errors.ts",
      "packages/midnight/src/health.ts",
      "packages/midnight/src/index.ts",
      "packages/midnight/src/indexer.ts",
      "packages/midnight/src/reader.ts",
    ]);
  });

  it("cannot reach the witnesses, the private state, the registry client or the transport", () => {
    for (const forbidden of [
      "witnesses.ts",
      "registry.ts",
      "registry-entry.ts",
      "midnight.ts",
      "wallet.ts",
      "testing.ts",
      "simulator.ts",
    ])
      expect(graph.files.filter((file) => file.endsWith(`/${forbidden}`))).toEqual([]);
  });

  it("loads no wallet SDK and no Midnight.js package: only zod and the Compact runtime", () => {
    expect(graph.packages).toEqual(["@midnight-ntwrk/compact-runtime", "node:url", "zod"]);
  });

  it("exports nothing that takes or builds a secret", () => {
    const names = Object.keys(readOnly);
    for (const forbidden of [
      "witnesses",
      "createRegistryPrivateState",
      "withClaimSecret",
      "joinRegistry",
      "deployRegistry",
      "midnightTransport",
      "buildProviders",
      "memberLeafOf",
      "claimOwnedBy",
      "pureCircuits",
      "Contract",
      "snapshotOf",
    ])
      expect(names).not.toContain(forbidden);
    expect(names).toContain("createClaimsReader");
    expect(names).toContain("isActive");
    expect(readOnly.packageName).toBe("@clearshade/midnight");
  });
});

describe("the other entries", () => {
  it("the registry entry reaches the witnesses, as it must, but no Midnight.js and no wallet", () => {
    const graph = reach(resolve(PACKAGE, "src/registry-entry.ts"));
    expect(graph.files).toContain("contracts/midnight/src/witnesses.ts");
    expect(graph.files).not.toContain("packages/midnight/src/midnight.ts");
    expect(graph.packages).toEqual(["@midnight-ntwrk/compact-runtime", "node:url", "zod"]);
  });

  it("only the Midnight.js entry loads Midnight.js 6 and the wallet SDK, and nothing of the old scope", () => {
    const graph = reach(resolve(PACKAGE, "src/midnight.ts"));
    expect(graph.packages).toEqual([
      "@midnight-ntwrk/compact-runtime",
      "@midnightntwrk/midnight-js-contracts",
      "@midnightntwrk/midnight-js-http-client-proof-provider",
      "@midnightntwrk/midnight-js-indexer-public-data-provider",
      "@midnightntwrk/midnight-js-level-private-state-provider",
      "@midnightntwrk/midnight-js-node-zk-config-provider",
      "@midnightntwrk/midnight-js-protocol/v9",
      "@midnightntwrk/midnight-js-protocol/v9/compact-js",
      "@midnightntwrk/midnight-js-types",
      "@midnightntwrk/midnight-js-utils",
      "@midnightntwrk/wallet-sdk",
      "node:crypto",
      "node:fs",
      "node:os",
      "node:path",
      "node:url",
      "rxjs",
    ]);
    expect(graph.packages.filter((name) => name.startsWith("@midnight-ntwrk/midnight-js"))).toEqual([]);
  });

  it("only the wallet entry is given a seed, and neither reader nor client can reach it", () => {
    const wallet = reach(resolve(PACKAGE, "src/wallet.ts"));
    expect(wallet.files).toEqual(["packages/midnight/src/wallet.ts"]);
    expect(wallet.packages).toEqual([
      "@midnightntwrk/midnight-js-protocol/v9",
      "@midnightntwrk/testkit-js",
      "@midnightntwrk/wallet-sdk",
      "node:crypto",
      "node:fs",
      "node:path",
      "rxjs",
    ]);
    for (const entry of ["src/index.ts", "src/registry-entry.ts", "src/midnight.ts", "src/testing.ts"]) {
      const graph = reach(resolve(PACKAGE, entry));
      expect(graph.files, entry).not.toContain("packages/midnight/src/wallet.ts");
      expect(graph.packages, entry).not.toContain("@midnightntwrk/testkit-js");
    }
  });

  it("pins every Midnight dependency to the exact version of DESIGN §15.1", () => {
    const manifest = JSON.parse(readFileSync(resolve(PACKAGE, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
      exports: Record<string, unknown>;
    };
    const all = { ...manifest.dependencies, ...manifest.devDependencies };
    for (const [name, version] of Object.entries(all)) {
      if (name.startsWith("@midnightntwrk/midnight-js-") || name === "@midnightntwrk/testkit-js")
        expect(version, name).toBe("6.0.0");
      expect(name.startsWith("@midnight-ntwrk/midnight-js"), name).toBe(false);
      expect(version, name).not.toMatch(/^[\^~]/);
    }
    expect(all["@midnightntwrk/wallet-sdk"]).toBe("2.0.1");
    expect(all["@midnight-ntwrk/compact-runtime"]).toBe("0.22.0");
    expect(Object.keys(manifest.exports)).toEqual([
      ".",
      "./registry",
      "./midnight-js",
      "./wallet",
      "./testing",
    ]);
  });
});
