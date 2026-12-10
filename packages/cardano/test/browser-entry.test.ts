import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import * as codecs from "../src/codecs/index.js";
import * as main from "../src/index.js";

/*
 * `@clearshade/cardano/codecs` is what a browser imports (the verify page, the importer's wallet
 * pages). It must not reach Mesh, whose package brings every chain provider with it, or any Node
 * API. This test walks the imports from the entry point and holds that, so a later import of
 * `node:fs` or `@meshsdk/core` in a codec fails here and not in someone's bundle.
 */

const packageRoot = resolve(fileURLToPath(import.meta.url), "../..");
const entry = resolve(packageRoot, "src/codecs/index.ts");

/** Packages the browser entry may import: pure JavaScript with no Node API. */
const ALLOWED_PACKAGES = ["@noble/hashes/blake2.js"];

/** Every module specifier a file imports or re-exports, type-only ones included. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/g))
    found.push(match[1] ?? "");
  for (const match of text.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)) found.push(match[1] ?? "");
  for (const match of text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g))
    found.push(match[1] ?? "");
  return found;
}

function walk(start: string): { files: Map<string, string>; packages: Set<string> } {
  const files = new Map<string, string>();
  const packages = new Set<string>();
  const queue = [start];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue;
    const text = readFileSync(file, "utf8");
    files.set(file, text);
    for (const specifier of specifiers(text)) {
      if (!specifier.startsWith(".")) {
        packages.add(specifier);
        continue;
      }
      const target = resolve(dirname(file), specifier.replace(/\.js$/, ".ts"));
      if (!existsSync(target)) throw new Error(`${file} imports ${specifier}, which is not a source file`);
      queue.push(target);
    }
  }
  return { files, packages };
}

describe("the browser entry point @clearshade/cardano/codecs", () => {
  const { files, packages } = walk(entry);
  const names = [...files.keys()].map((file) => relative(packageRoot, file)).sort();

  it("is declared in package.json beside the main entry", () => {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as {
      exports: Record<string, { types: string; import: string }>;
    };
    expect(manifest.exports["./codecs"]).toEqual({
      types: "./dist/codecs/index.d.ts",
      import: "./dist/codecs/index.js",
    });
    expect(manifest.exports["."]?.import).toBe("./dist/index.js");
  });

  it("reaches the codecs, the CBOR rules and the time helpers", () => {
    expect(names).toEqual(
      expect.arrayContaining([
        "src/codecs/index.ts",
        "src/codecs/output-reference.ts",
        "src/codecs/redeemers.ts",
        "src/codecs/registry.ts",
        "src/codecs/title.ts",
        "src/plutus-cbor.ts",
        "src/plutus-json.ts",
        "src/time.ts",
        "src/types.ts",
      ]),
    );
  });

  it("does not reach the blueprint loader, the deployment file or the command", () => {
    for (const name of names) {
      expect(name).not.toMatch(/blueprint|deployment|bin\//);
    }
  });

  it("imports no package but the hash function: not Mesh, not a provider, not zod", () => {
    expect([...packages].sort()).toEqual(ALLOWED_PACKAGES);
  });

  it("uses no Node API in any file it reaches", () => {
    for (const [file, text] of files) {
      const name = relative(packageRoot, file);
      // Comments may name these; code may not.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      expect(code, name).not.toMatch(/["']node:/);
      expect(code, name).not.toMatch(/\bBuffer\b/);
      expect(code, name).not.toMatch(/\bprocess\s*\./);
      expect(code, name).not.toMatch(/\brequire\s*\(/);
      expect(code, name).not.toMatch(/\b__dirname\b|\b__filename\b|import\.meta/);
    }
  });

  it("catches a Node import, a Mesh import and a Buffer when one is there", () => {
    // The walker and the patterns above, shown to fire on the things they guard against.
    expect(
      specifiers('import { readFileSync } from "node:fs";\nimport { core } from "@meshsdk/core";'),
    ).toEqual(["node:fs", "@meshsdk/core"]);
    expect(specifiers('export * from "./a.js";\nexport type { B } from "./b.js";\nimport "./c.js";')).toEqual(
      ["./a.js", "./b.js", "./c.js"],
    );
    expect(specifiers('const fs = await import("node:fs");\nconst os = require("node:os");')).toEqual([
      "node:fs",
      "node:os",
    ]);
    const { packages: fromMain } = walk(resolve(packageRoot, "src/index.ts"));
    expect([...fromMain]).toEqual(expect.arrayContaining(["node:fs", "@meshsdk/core", "zod"]));
  });

  it("exports the same codecs as the main entry", () => {
    const fromMain = main as Record<string, unknown>;
    for (const [name, value] of Object.entries(codecs)) expect(fromMain[name], name).toBe(value);
    expect(Object.keys(codecs)).toEqual(
      expect.arrayContaining([
        "decodeTitleDatum",
        "encodeTitleDatum",
        "decodeRegistryDatum",
        "decodeTitleAction",
        "titleAssetName",
        "toCbor",
        "fromCbor",
        "upperSlotBefore",
        "tryDecode",
      ]),
    );
    // And nothing that reads a file or needs Mesh.
    for (const name of ["loadBlueprint", "verifyDeployment", "applyParams", "parseDeployment"]) {
      expect(Object.keys(codecs)).not.toContain(name);
      expect(Object.keys(main)).toContain(name);
    }
  });
});
