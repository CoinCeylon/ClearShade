import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/*
 * The wall around custody (issue #16): decrypted key bytes live only inside apps/api/src/custody.
 * These tests read the source text. They fail if a file outside that folder imports anything of
 * custody but its public entry, or reads the `custody_keys` table, and if anything inside it
 * prints, logs or returns key material.
 */
const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const CUSTODY = join(SRC, "custody");
const WORKER_SRC = fileURLToPath(new URL("../../../worker/src", import.meta.url));

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

/** Every module a file imports, re-exports or loads: the text between the quotes. */
function imports(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    // import … from "x" and export … from "x", on one line or several
    /^\s*(?:import|export)\b[^"';]*?\bfrom\s*["']([^"']+)["']/gm,
    // import "x"
    /^\s*import\s*["']([^"']+)["']/gm,
    // import("x") and require("x")
    /\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns)
    for (const match of text.matchAll(pattern)) if (match[1] !== undefined) found.push(match[1]);
  return found;
}

const name = (path: string) => relative(SRC, path).split(sep).join("/");
const inside = (path: string) => path === CUSTODY || path.startsWith(CUSTODY + sep);

const apiFiles = sources(SRC);
const outside = apiFiles.filter((path) => !inside(path));
const custodyFiles = apiFiles.filter(inside);

describe("the wall around custody", () => {
  it("is tested against real files", () => {
    expect(outside.length).toBeGreaterThan(20);
    expect(custodyFiles.map(name).sort()).toEqual([
      "custody/address.ts",
      "custody/audit.ts",
      "custody/cbor.ts",
      "custody/index.ts",
      "custody/intents.ts",
      "custody/key-hash-cli.ts",
      "custody/keystore.ts",
      "custody/policy.ts",
      "custody/ports.ts",
      "custody/refusal.ts",
      "custody/seed.ts",
      "custody/sign.ts",
      "custody/tx-decoder.ts",
    ]);
    expect(
      imports('import { a } from "./x.js";\nexport * from "../y.js";\nconst z = await import("./z.js");'),
    ).toEqual(["./x.js", "../y.js", "./z.js"]);
  });

  it("lets the rest of the API import custody's public entry and nothing behind it", () => {
    const offenders: string[] = [];
    let used = 0;
    for (const file of outside)
      for (const specifier of imports(readFileSync(file, "utf8"))) {
        if (!specifier.startsWith(".")) continue;
        const target = resolve(dirname(file), specifier);
        if (!inside(target)) continue;
        used += 1;
        if (target !== join(CUSTODY, "index.js")) offenders.push(`${name(file)} imports ${specifier}`);
      }
    expect(offenders).toEqual([]);
    // The seed is the one user so far; the check above did look at something.
    expect(used).toBeGreaterThanOrEqual(1);
  });

  it("keeps the custody_keys table to custody: no other file names it or its sealed columns", () => {
    // The table is defined in the schema, which is the one place outside custody that may name it.
    const allowed = new Set(["db/schema.ts"]);
    const secretColumns =
      /\b(custodyKeys|custody_keys|wrappedDek|wrapped_dek|dekIv|dek_iv|dekAuthTag|dek_auth_tag)\b/;
    const offenders = outside
      .filter((file) => !allowed.has(name(file)))
      .filter((file) => secretColumns.test(readFileSync(file, "utf8")))
      .map(name);
    expect(offenders).toEqual([]);
    // The worker shares the database package: it must not reach for the table either.
    const worker = sources(WORKER_SRC).filter(
      (file) =>
        secretColumns.test(readFileSync(file, "utf8")) ||
        /custody\/(?!index)/.test(readFileSync(file, "utf8")),
    );
    expect(worker.map((file) => relative(WORKER_SRC, file))).toEqual([]);
  });

  it("opens sealed keys in one file only", () => {
    const opens = (text: string) => /createDecipheriv|\.unwrap\(|\bopen\(/.test(text);
    expect(custodyFiles.filter((file) => opens(readFileSync(file, "utf8"))).map(name)).toEqual([
      "custody/keystore.ts",
    ]);
    // And only that file reads the sealed columns.
    const sealed = /\.(ciphertext|wrappedDek|dekIv|dekAuthTag|authTag)\b/;
    expect(custodyFiles.filter((file) => sealed.test(readFileSync(file, "utf8"))).map(name)).toEqual([
      "custody/keystore.ts",
    ]);
    expect(
      outside
        .filter((file) => /createDecipheriv|createPrivateKey/.test(readFileSync(file, "utf8")))
        .map(name),
    ).toEqual([]);
  });

  it("never prints or logs from inside custody, except the one line of the key-hash command", () => {
    const prints =
      /console\.|process\.(stdout|stderr)\.write|\.log\.(trace|debug|info|warn|error|fatal)\(|\blogger\b/;
    expect(custodyFiles.filter((file) => prints.test(readFileSync(file, "utf8"))).map(name)).toEqual([
      "custody/key-hash-cli.ts",
    ]);
    // That command reads the key hash column and nothing sealed.
    const cli = readFileSync(join(CUSTODY, "key-hash-cli.ts"), "utf8");
    expect(cli).toContain("keyHash: custodyKeys.keyHash");
    expect(cli).not.toMatch(/ciphertext|wrappedDek|publicKey|masterKey|readCustodyMasterKey|select\(\)/);
  });

  it("has no function that gives a key out", () => {
    const exported: string[] = [];
    for (const file of custodyFiles)
      for (const match of readFileSync(file, "utf8").matchAll(
        /export (?:async )?(?:function|const|class) (\w+)/g,
      ))
        if (match[1] !== undefined) exported.push(match[1]);
    expect(exported.length).toBeGreaterThan(20);
    expect(
      exported.filter((exportedName) =>
        /export|decrypt|reveal|dump|privateKey|getKey|loadKey|secret/i.test(exportedName),
      ),
    ).toEqual([]);
    // The two functions that do touch a key return an ID and a hash, or a signature.
    const keystore = readFileSync(join(CUSTODY, "keystore.ts"), "utf8");
    expect(keystore).toMatch(/export async function generateKey\([^)]*\): Promise<NewKey>/s);
    expect(keystore).toMatch(/export async function signWithKey\([^)]*\): Promise<KeySignature>/s);
    expect(keystore).toContain("export type NewKey = { keyId: string; keyHash: string };");
    expect(keystore).toContain("export type KeySignature = { publicKey: string; signature: string };");
    // Whatever held a key is cleared in a `finally`, so also when something throws.
    expect(keystore.match(/\.fill\(0\)/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("does not depend on Mesh or any other transaction library: it reads and signs by itself", () => {
    const external = new Set<string>();
    for (const file of custodyFiles)
      for (const specifier of imports(readFileSync(file, "utf8")))
        if (!specifier.startsWith(".")) external.add(specifier);
    expect([...external].sort()).toEqual([
      "@clearshade/cardano/codecs",
      "@clearshade/shared",
      "drizzle-orm",
      "node:crypto",
      "node:util",
    ]);
  });
});
