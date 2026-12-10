import { createPrivateKey, createPublicKey, sign as nodeSign } from "node:crypto";
import { inspect } from "node:util";

import { hex } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import {
  CHECKER_SECRET_ENV,
  CheckerKey,
  CheckerKeyConfigError,
  loadCheckerKey,
} from "../../src/checks/checker-key.js";

/* Test seeds, derived here from constants. Neither is a key anyone uses. */
const ONES = new Uint8Array(32).fill(1);
const COUNTING = Uint8Array.from({ length: 32 }, (_, index) => index);
const ONES_HEX = hex(ONES);
const COUNTING_HEX = hex(COUNTING);

/** The same seed as a Node key object: PKCS#8 is a fixed 16-byte prefix, then the 32 bytes. */
const nodeKey = (seed: Uint8Array) =>
  createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed)]),
    format: "der",
    type: "pkcs8",
  });

describe("the checker key", () => {
  it("derives the Ed25519 public key of its seed", () => {
    const key = CheckerKey.fromSeed(ONES);
    expect(key.publicKeyHex).toBe("8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c");
    expect(hex(key.publicKey)).toBe(key.publicKeyHex);
    // Node's own Ed25519 derives the same public key from the same seed.
    const jwk = createPublicKey(nodeKey(COUNTING)).export({ format: "jwk" });
    expect(CheckerKey.fromSeed(COUNTING).publicKeyHex).toBe(
      Buffer.from(jwk.x ?? "", "base64url").toString("hex"),
    );
  });

  it("signs a 32-byte hash exactly as Node's Ed25519 does (signatures are deterministic)", () => {
    const hash = new Uint8Array(32).fill(7);
    const signature = CheckerKey.fromSeed(COUNTING).sign(hash);
    expect(signature).toHaveLength(64);
    expect(hex(signature)).toBe(nodeSign(null, hash, nodeKey(COUNTING)).toString("hex"));
    expect(hex(CheckerKey.fromSeed(COUNTING).sign(hash))).toBe(hex(signature));
  });

  it("signs nothing but a 32-byte hash", () => {
    const key = CheckerKey.fromSeed(ONES);
    for (const length of [0, 1, 31, 33, 64, 1000])
      expect(() => key.sign(new Uint8Array(length)), String(length)).toThrow(RangeError);
    expect(() => key.sign("a".repeat(32) as unknown as Uint8Array)).toThrow(RangeError);
  });

  it("needs a seed of exactly 32 bytes", () => {
    for (const length of [0, 16, 31, 33, 64])
      expect(() => CheckerKey.fromSeed(new Uint8Array(length)), String(length)).toThrow(RangeError);
  });

  it("keeps its own copy of the seed", () => {
    const seed = Uint8Array.from(COUNTING);
    const key = CheckerKey.fromSeed(seed);
    const before = hex(key.sign(new Uint8Array(32)));
    seed.fill(0);
    expect(hex(key.sign(new Uint8Array(32)))).toBe(before);
  });
});

describe("the seed has no way out of the key object", () => {
  const key = CheckerKey.fromSeed(COUNTING);
  const leaks = (text: string) =>
    text.toLowerCase().includes(COUNTING_HEX) ||
    text.includes(Buffer.from(COUNTING).toString("base64")) ||
    // util.inspect prints bytes as decimal numbers, padded and wrapped.
    text.replace(/\s+/g, "").includes("0,1,2,3,4,5,6,7,8,9,10,11");

  it("sanity: the leak detector sees the seed in a plain object", () => {
    expect(leaks(inspect({ seed: COUNTING }, { maxArrayLength: null }))).toBe(true);
    expect(leaks(JSON.stringify({ seed: COUNTING_HEX }))).toBe(true);
  });

  it("not through JSON", () => {
    expect(JSON.stringify(key)).toBe(`{"algorithm":"Ed25519","publicKey":"${key.publicKeyHex}"}`);
    expect(leaks(JSON.stringify({ config: { key } }))).toBe(false);
  });

  it("not through console.log, util.inspect or String()", () => {
    for (const options of [{}, { showHidden: true, depth: null, maxArrayLength: null, getters: true }]) {
      expect(leaks(inspect(key, options))).toBe(false);
      expect(leaks(inspect({ deps: { key } }, options))).toBe(false);
    }
    expect(inspect(key)).toBe(`CheckerKey(${key.publicKeyHex})`);
    expect(String(key)).toBe(`CheckerKey(${key.publicKeyHex})`);
    expect(leaks(String(key))).toBe(false);
  });

  it("not through its properties", () => {
    const record = key as unknown as Record<string, unknown>;
    expect(Object.keys(key).sort()).toEqual(["publicKey", "publicKeyHex"]);
    expect(Object.getOwnPropertyNames(key).sort()).toEqual(["publicKey", "publicKeyHex"]);
    expect(Object.getOwnPropertySymbols(key)).toEqual([]);
    expect(record.seed).toBeUndefined();
    expect(record.secret).toBeUndefined();
    expect(leaks(JSON.stringify(Object.entries(key).map(([name, value]) => [name, inspect(value)])))).toBe(
      false,
    );
  });

  it("not through an error thrown while signing", () => {
    try {
      key.sign(new Uint8Array(5));
      expect.unreachable();
    } catch (error) {
      expect(leaks(inspect(error, { showHidden: true, depth: null }))).toBe(false);
    }
  });
});

describe("loading the key from configuration", () => {
  it("is read from CHECKER_ED25519_SECRET, 64 hexadecimal characters in either case", () => {
    expect(CHECKER_SECRET_ENV).toBe("CHECKER_ED25519_SECRET");
    const key = loadCheckerKey({ CHECKER_ED25519_SECRET: COUNTING_HEX });
    expect(key.publicKeyHex).toBe(CheckerKey.fromSeed(COUNTING).publicKeyHex);
    expect(loadCheckerKey({ CHECKER_ED25519_SECRET: COUNTING_HEX.toUpperCase() }).publicKeyHex).toBe(
      key.publicKeyHex,
    );
  });

  it.each([
    ["missing", {}, "is not set"],
    ["empty", { CHECKER_ED25519_SECRET: "" }, "is not set"],
    ["too short", { CHECKER_ED25519_SECRET: COUNTING_HEX.slice(2) }, "64 hexadecimal characters"],
    ["too long", { CHECKER_ED25519_SECRET: `${COUNTING_HEX}00` }, "64 hexadecimal characters"],
    [
      "not hexadecimal",
      { CHECKER_ED25519_SECRET: `${COUNTING_HEX.slice(0, 62)}zz` },
      "64 hexadecimal characters",
    ],
    [
      "base64, as an older note in .env.example says",
      { CHECKER_ED25519_SECRET: Buffer.from(COUNTING).toString("base64") },
      "64 hexadecimal characters",
    ],
    ["with spaces around it", { CHECKER_ED25519_SECRET: ` ${COUNTING_HEX} ` }, "64 hexadecimal characters"],
    [
      "the placeholder of .env.example",
      { CHECKER_ED25519_SECRET: "<32-bytes-hex>" },
      "64 hexadecimal characters",
    ],
    ["all zeros", { CHECKER_ED25519_SECRET: "00".repeat(32) }, "placeholder"],
    ["the test key of this repository", { CHECKER_ED25519_SECRET: ONES_HEX }, "placeholder"],
    ["all 0xff", { CHECKER_ED25519_SECRET: "ff".repeat(32) }, "placeholder"],
  ] as [string, Record<string, string>, string][])("refuses a setting that is %s", (_, env, message) => {
    expect(() => loadCheckerKey(env)).toThrow(CheckerKeyConfigError);
    expect(() => loadCheckerKey(env)).toThrow(message);
  });

  it("names the setting in its errors, and never the value", () => {
    const values = [
      COUNTING_HEX.slice(2),
      `${COUNTING_HEX}00`,
      `${COUNTING_HEX.slice(0, 62)}zz`,
      "ab".repeat(32),
    ];
    for (const value of values) {
      try {
        loadCheckerKey({ CHECKER_ED25519_SECRET: value });
        expect.unreachable();
      } catch (error) {
        const shown = inspect(error, { showHidden: true, depth: null });
        expect(shown).toContain("CHECKER_ED25519_SECRET");
        expect(shown).not.toContain(value);
        expect(shown).not.toContain(value.slice(0, 16));
      }
    }
  });

  it("does not read any other setting", () => {
    expect(() => loadCheckerKey({ CHECKER_SIGNING_KEY: COUNTING_HEX, CHECKER_SECRET: COUNTING_HEX })).toThrow(
      "CHECKER_ED25519_SECRET is not set",
    );
  });
});
