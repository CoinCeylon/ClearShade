import argon2 from "argon2";
import { describe, expect, it } from "vitest";

import { ARGON2_OPTIONS, hashPassword, verifyPassword } from "../../src/auth/password.js";

// Made up for these tests.
const PASSWORD = "fake-password-for-tests";

describe("passwords", () => {
  it("password_hash_is_argon2id", async () => {
    const hash = await hashPassword(PASSWORD);
    // The parameters OWASP gives for argon2id: 19 MiB, 2 passes, 1 lane.
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    expect(ARGON2_OPTIONS).toMatchObject({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
    expect(hash).not.toContain(PASSWORD);
  });

  it("verifies the right password and no other", async () => {
    const hash = await hashPassword(PASSWORD);
    expect(await verifyPassword(hash, PASSWORD)).toBe(true);
    expect(await verifyPassword(hash, `${PASSWORD} `)).toBe(false);
    expect(await verifyPassword(hash, PASSWORD.toUpperCase())).toBe(false);
    expect(await verifyPassword(hash, "")).toBe(false);
  });

  it("salts each hash, so one password never gives the same hash twice", async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });

  it("answers false, not an error, for a stored value that is not an argon2id hash", async () => {
    for (const stored of [
      "",
      PASSWORD,
      "$2b$10$abcdefghijklmnopqrstuv",
      "$argon2i$v=19$m=16,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g",
      "$argon2id$not-a-real-hash",
    ])
      expect(await verifyPassword(stored, PASSWORD), stored).toBe(false);
  });

  it("accepts only argon2id: the right password does not verify against another kind of hash", async () => {
    // Hashes of the right password, made by the variants this API does not use.
    const weak = { memoryCost: 1024, timeCost: 2, parallelism: 1 };
    for (const other of [
      await argon2.hash(PASSWORD, { ...weak, type: argon2.argon2i }),
      await argon2.hash(PASSWORD, { ...weak, type: argon2.argon2d }),
    ]) {
      expect(await argon2.verify(other, PASSWORD)).toBe(true);
      expect(await verifyPassword(other, PASSWORD)).toBe(false);
    }
  });
});
