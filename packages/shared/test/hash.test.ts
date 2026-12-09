import { describe, expect, it } from "vitest";

import { blake2b224, blake2b256, bytesEqual, fromHex, hex, hmacSha256, sha256, utf8 } from "../src/index.js";
import { vectors } from "./vectors.js";

describe("hash_known_answers", () => {
  it("sha256 of empty input", () => {
    expect(hex(sha256(new Uint8Array()))).toBe(vectors.hashes.sha256Empty);
  });

  it("blake2b-256 of empty input", () => {
    expect(hex(blake2b256(new Uint8Array()))).toBe(vectors.hashes.blake2b256Empty);
  });

  it("blake2b-256 hashes the concatenation of its parts", () => {
    expect(hex(blake2b256(utf8("ab"), utf8("c")))).toBe(hex(blake2b256(utf8("abc"))));
  });

  it("blake2b-224 has 28 bytes", () => {
    expect(blake2b224(new Uint8Array()).length).toBe(28);
  });

  it("RFC 4231 HMAC-SHA-256 test case 1", () => {
    const tc = vectors.hashes.hmacRfc4231Case1;
    expect(hex(hmacSha256(fromHex(tc.keyHex), utf8(tc.dataUtf8)))).toBe(tc.mac);
  });
});

describe("byte helpers", () => {
  it("round-trips hex", () => {
    expect(hex(fromHex("00ff10Ab"))).toBe("00ff10ab");
  });

  it("rejects bad hex", () => {
    expect(() => fromHex("abc")).toThrow(TypeError);
    expect(() => fromHex("zz")).toThrow(TypeError);
  });

  it("compares bytes", () => {
    expect(bytesEqual(fromHex("0102"), fromHex("0102"))).toBe(true);
    expect(bytesEqual(fromHex("0102"), fromHex("0103"))).toBe(false);
    expect(bytesEqual(fromHex("01"), fromHex("0102"))).toBe(false);
  });
});
