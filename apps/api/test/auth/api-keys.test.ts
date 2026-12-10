import { hex, sha256, utf8 } from "@clearshade/shared";
import { describe, expect, it, vi } from "vitest";

import { API_KEY_PREFIX, hashApiKey, looksLikeApiKey, newApiKey } from "../../src/auth/api-keys.js";

const { systemRandom } = vi.hoisted(() => ({
  systemRandom: vi.fn((size: number) => Buffer.alloc(size, 2)),
}));
vi.mock("node:crypto", async (original) => ({
  ...(await original<typeof import("node:crypto")>()),
  randomBytes: systemRandom,
}));

/** 32 bytes of 0x01: a fixed, obviously fake source, so no real key is made here. */
const ones = (size: number) => new Uint8Array(size).fill(1);

describe("API keys", () => {
  it("makes cs_test_ and 32 bytes in base64url", () => {
    const made = newApiKey(ones);
    expect(made.key).toBe(API_KEY_PREFIX + Buffer.from(ones(32)).toString("base64url"));
    expect(made.key).toMatch(/^cs_test_[A-Za-z0-9_-]{43}$/);
  });

  it("gives the first 12 characters to show and the SHA-256 to store", () => {
    const made = newApiKey(ones);
    expect(made.prefix).toBe(made.key.slice(0, 12));
    expect(made.prefix).toHaveLength(12);
    expect(made.hash).toBe(hex(sha256(utf8(made.key))));
    expect(made.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashApiKey(made.key)).toBe(made.hash);
    expect(hashApiKey(`${made.key}x`)).not.toBe(made.hash);
  });

  it("takes its bytes from the system's random source unless given another", () => {
    // The system source is replaced for this file (see the mock above), so no real key is made.
    systemRandom.mockClear();
    const made = newApiKey();
    expect(systemRandom).toHaveBeenCalledExactlyOnceWith(32);
    expect(made.key).toBe(API_KEY_PREFIX + Buffer.alloc(32, 2).toString("base64url"));
  });

  it("gives a different key for different bytes", () => {
    const twos = (size: number) => new Uint8Array(size).fill(2);
    expect(newApiKey(ones).key).not.toBe(newApiKey(twos).key);
    expect(newApiKey(ones).hash).not.toBe(newApiKey(twos).hash);
  });

  it("never makes a live key: test networks only", () => {
    expect(API_KEY_PREFIX).toBe("cs_test_");
    expect(newApiKey(ones).key.startsWith("cs_live_")).toBe(false);
  });

  it("refuses a random source that gives too few bytes", () => {
    expect(() => newApiKey(() => new Uint8Array(16))).toThrow(RangeError);
    expect(() => newApiKey(() => new Uint8Array(0))).toThrow(RangeError);
  });

  it("takes for a key only cs_test_ and 43 base64url characters: never a live key", () => {
    const key = newApiKey(ones).key;
    expect(looksLikeApiKey(key)).toBe(true);
    for (const other of [
      key.replace("cs_test_", "cs_live_"),
      key.replace("cs_test_", "cs_prod_"),
      key.slice(0, -1),
      `${key}A`,
      ` ${key}`,
      key.replace("cs_test_", ""),
      "cs_test_",
      "",
      `${key}\n`,
    ])
      expect(looksLikeApiKey(other), JSON.stringify(other.slice(0, 12))).toBe(false);
  });
});
