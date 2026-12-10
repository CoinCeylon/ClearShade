import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gitIgnores } from "../src/lib/keys.js";
import { parseParty, readSeed, seedPath, writeNewSeed } from "../src/lib/midnight-seed.js";

const ignored = () => true;

describe("Midnight wallet seeds", () => {
  let root: string;
  const logs: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "midnight-seed-"));
    logs.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("writes 32 random bytes as hex", () => {
    writeNewSeed("bank-a", root, ignored);
    expect(readSeed("bank-a", root)).toMatch(/^[0-9a-f]{64}$/);
    writeNewSeed("bank-b", root, ignored);
    expect(readSeed("bank-b", root)).not.toBe(readSeed("bank-a", root));
  });

  it.skipIf(process.platform === "win32")("gives the seed file mode 0600", () => {
    const path = writeNewSeed("bank-a", root, ignored);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses to overwrite an existing seed", () => {
    const path = writeNewSeed("consortium", root, ignored);
    const before = readFileSync(path, "utf8");
    expect(() => writeNewSeed("consortium", root, ignored)).toThrow(/never overwritten/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("writes nothing when git would not ignore the file", () => {
    expect(() => writeNewSeed("bank-c", root, () => false)).toThrow(/not git-ignored/);
    expect(() => readSeed("bank-c", root)).toThrow(/no Midnight seed/);
  });

  it("never puts seed bytes in log output or errors", () => {
    writeNewSeed("bank-a", root, ignored);
    const seed = readSeed("bank-a", root);
    expect(() => writeNewSeed("bank-a", root, ignored)).toThrow();
    // A malformed file: the error names the file, not its content.
    mkdirSync(dirname(seedPath("bank-b", root)), { recursive: true });
    writeFileSync(seedPath("bank-b", root), "not-a-seed-0123456789abcdef");
    let message = "";
    try {
      readSeed("bank-b", root);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/not a 32-byte hex seed/);
    expect(message).not.toContain("0123456789abcdef");
    expect(logs.join("\n")).not.toContain(seed);
  });

  it("accepts only the four parties", () => {
    expect(parseParty("bank-a")).toBe("bank-a");
    expect(() => parseParty("bank-d")).toThrow(/must be one of/);
    expect(() => parseParty(undefined)).toThrow(/required/);
  });

  it("is git-ignored in this repository", () => {
    expect(gitIgnores(".keys/bank-a/midnight-wallet.seed")).toBe(true);
    expect(gitIgnores(".keys/bank-a/wallet-state/preview-0000.json")).toBe(true);
  });
});
