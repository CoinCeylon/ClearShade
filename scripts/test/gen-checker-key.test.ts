import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CHECKER_SEED_RELATIVE,
  checkerKeyInstructions,
  checkerSeedPath,
  hasCheckerSeed,
  readCheckerPublicKey,
  writeNewCheckerSeed,
} from "../src/lib/checker-key.js";
import { gitIgnores } from "../src/lib/keys.js";

const ignored = () => true;

/*
 * No random key is made in these tests. The "random" source is a constant: the bytes 0 to 31, and the
 * bytes 32 to 63 where a second key is needed. Both are fixed, public and sign nothing.
 */
const COUNTING = Uint8Array.from({ length: 32 }, (_, index) => index);
const COUNTING_HEX = Buffer.from(COUNTING).toString("hex");
const fixed = (bytes: Uint8Array) => () => bytes;

describe("the checker key script", () => {
  let root: string;
  const logs: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "checker-key-"));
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

  it("writes the 32 bytes of the random source as hex, and returns the public key", () => {
    const { path, publicKey } = writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    expect(path).toBe(checkerSeedPath(root));
    expect(readFileSync(path, "utf8")).toBe(`${COUNTING_HEX}\n`);
    expect(publicKey).toBe(Buffer.from(ed25519.getPublicKey(COUNTING)).toString("hex"));
    expect(publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(hasCheckerSeed(root)).toBe(true);
    expect(readCheckerPublicKey(root)).toBe(publicKey);
  });

  it("asks the random source for exactly 32 bytes", () => {
    const sizes: number[] = [];
    writeNewCheckerSeed(root, ignored, (size) => {
      sizes.push(size);
      return COUNTING;
    });
    expect(sizes).toEqual([32]);
  });

  it("the public key verifies a signature made with the seed", () => {
    const { publicKey } = writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    const hash = new Uint8Array(32).fill(7);
    const signature = ed25519.sign(hash, COUNTING);
    expect(ed25519.verify(signature, hash, Buffer.from(publicKey, "hex"), { zip215: false })).toBe(true);
  });

  it.skipIf(process.platform === "win32")("gives the seed file mode 0600 and its folder mode 0700", () => {
    const { path } = writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  });

  it("refuses to overwrite an existing key", () => {
    const { path } = writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    const before = readFileSync(path, "utf8");
    const second = Uint8Array.from({ length: 32 }, (_, index) => index + 32);
    expect(() => writeNewCheckerSeed(root, ignored, fixed(second))).toThrow(/never overwritten/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("writes nothing when git would not ignore the file", () => {
    expect(() => writeNewCheckerSeed(root, () => false, fixed(COUNTING))).toThrow(/not git-ignored/);
    expect(hasCheckerSeed(root)).toBe(false);
    expect(() => readCheckerPublicKey(root)).toThrow(/no checker key yet/);
  });

  it.each([
    ["too few bytes", new Uint8Array(16).fill(3)],
    ["too many bytes", Uint8Array.from({ length: 64 }, (_, index) => index)],
    ["all zeros", new Uint8Array(32)],
    ["one repeated byte", new Uint8Array(32).fill(1)],
  ])("writes nothing when the random source gives %s", (_, bytes) => {
    expect(() => writeNewCheckerSeed(root, ignored, fixed(bytes))).toThrow(/did not give 32 random bytes/);
    expect(hasCheckerSeed(root)).toBe(false);
  });

  it("the path it writes is one this repository's .gitignore covers", () => {
    expect(CHECKER_SEED_RELATIVE).toBe(".keys/checker/checker-ed25519.seed");
    expect(gitIgnores(CHECKER_SEED_RELATIVE)).toBe(true);
  });

  it("never puts the seed in the instructions, in log output or in an error", () => {
    const { publicKey } = writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    const instructions = checkerKeyInstructions(publicKey).join("\n");
    expect(instructions).toContain(publicKey);
    expect(instructions).toContain(CHECKER_SEED_RELATIVE);
    expect(instructions).toContain("CHECKER_ED25519_SECRET");
    expect(instructions).toContain("CHECKER_PUBLIC_KEY");
    expect(instructions).toContain("NEXT_PUBLIC_CHECKER_PUBLIC_KEY");
    expect(instructions).not.toContain(COUNTING_HEX);

    let message = "";
    try {
      writeNewCheckerSeed(root, ignored, fixed(COUNTING));
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/never overwritten/);
    expect(message).not.toContain(COUNTING_HEX);
    expect(logs.join("\n")).not.toContain(COUNTING_HEX);
    expect(logs).toEqual([]);
  });

  it("a malformed seed file is named in the error, and its content is not", () => {
    const path = checkerSeedPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not-a-seed-0123456789abcdef");
    let message = "";
    try {
      readCheckerPublicKey(root);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(`${CHECKER_SEED_RELATIVE} is not a 32-byte hex seed`);
    expect(message).not.toContain("0123456789abcdef");
    // Upper-case hex is not what the script writes, and is refused rather than guessed at.
    writeFileSync(path, COUNTING_HEX.toUpperCase());
    expect(() => readCheckerPublicKey(root)).toThrow(/not a 32-byte hex seed/);
  });
});
