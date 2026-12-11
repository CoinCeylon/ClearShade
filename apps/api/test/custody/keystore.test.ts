import { createPrivateKey, createPublicKey, verify } from "node:crypto";

import { blake2b224, hex } from "@clearshade/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as custodyApi from "../../src/custody/index.js";
import {
  envKeyWrapper,
  generateKey,
  KeystoreError,
  open,
  seal,
  signWithKey,
} from "../../src/custody/keystore.js";
import { seededDatabase, type Seeded } from "../auth/harness.js";
import { dumpEverything, findTestDatabase, fixedBytes } from "../db/harness.js";

const found = await findTestDatabase();

/** A test value: 32 bytes of 0x4d. The master key of nothing. */
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);
/** Another test value, for the tests that use the wrong key. */
const OTHER_MASTER_KEY = Buffer.alloc(32, 0x4e);
const NOW = new Date("2026-12-10T08:00:00.000Z");
const DIGEST = Buffer.alloc(32, 0xb0);

/**
 * A fixed source of "random" bytes, different for each `stream` number, so that each test key is a
 * different key and no real one is ever made. Byte i of call n of stream s is derived from s, n and i.
 */
function fixedSource(stream: number): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from(
      { length: size },
      (_unused, index) => (stream * 61 + call * 37 + index * 11 + 1) % 256,
    );
  };
}
let streams = 100;
const nextSource = () => fixedSource((streams += 1));

/** What a stream gives, call by call: the test knows the "random" bytes the module drew. */
function fixedCalls(stream: number, sizes: number[]): Buffer[] {
  const source = fixedSource(stream);
  return sizes.map((size) => Buffer.from(source(size)));
}

describe("sealing", () => {
  const key = Buffer.alloc(32, 1);
  const aad = Buffer.from("custody:v1:test");

  it("envelope_roundtrip", () => {
    const plaintext = Buffer.from("thirty-two bytes of test content");
    const box = seal(key, plaintext, aad, fixedBytes());
    expect(box.iv).toHaveLength(12);
    expect(box.tag).toHaveLength(16);
    expect(box.ciphertext).toHaveLength(plaintext.length);
    expect(box.ciphertext.equals(plaintext)).toBe(false);
    expect(open(key, box, aad).equals(plaintext)).toBe(true);

    // The data key is wrapped the same way, under the master key.
    const wrapper = envKeyWrapper(TEST_MASTER_KEY, 3, fixedBytes());
    const dataKey = Buffer.alloc(32, 7);
    const wrapped = wrapper.wrap(dataKey, aad);
    expect(wrapped.version).toBe(3);
    expect(wrapped.wrapped.equals(dataKey)).toBe(false);
    expect(wrapper.unwrap(wrapped, aad).equals(dataKey)).toBe(true);
  });

  it("opens nothing after one byte of the box, the key or the additional data has changed", () => {
    const box = seal(key, Buffer.from("content"), aad, fixedBytes());
    const flipped = (buffer: Buffer) => {
      const copy = Buffer.from(buffer);
      copy[0] = (copy[0] ?? 0) ^ 1;
      return copy;
    };
    expect(() => open(key, { ...box, ciphertext: flipped(box.ciphertext) }, aad)).toThrow();
    expect(() => open(key, { ...box, iv: flipped(box.iv) }, aad)).toThrow();
    expect(() => open(key, { ...box, tag: flipped(box.tag) }, aad)).toThrow();
    expect(() => open(flipped(key), box, aad)).toThrow();
    expect(() => open(key, box, Buffer.from("custody:v1:other"))).toThrow();
    // A shortened tag is refused, not accepted as a weaker check.
    expect(() => open(key, { ...box, tag: box.tag.subarray(0, 4) }, aad)).toThrow();
  });

  it("takes only a 32-byte key and a random source that gives what it is asked for", () => {
    expect(() => seal(Buffer.alloc(16), Buffer.alloc(1), aad, fixedBytes())).toThrow(RangeError);
    expect(() => seal(key, Buffer.alloc(1), aad, () => new Uint8Array(4))).toThrow(RangeError);
    expect(() => envKeyWrapper(Buffer.alloc(31), 1)).toThrow(RangeError);
    expect(() => envKeyWrapper(TEST_MASTER_KEY, 0)).toThrow(RangeError);
  });
});

describe.skipIf(!found.ok)("the key store", () => {
  let seeded: Seeded;
  let carrierOrg: string;
  let exporterOrg: string;
  const wrapper = envKeyWrapper(TEST_MASTER_KEY, 1, fixedBytes());

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
    const { rows } = await seeded.database.admin.query<{ slug: string; id: string }>(
      "select slug, id from organisations",
    );
    carrierOrg = rows.find((row) => row.slug === "demo-ocean-line")?.id ?? "";
    exporterOrg = rows.find((row) => row.slug === "demo-tea-exports")?.id ?? "";
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });

  const row = async (keyId: string) =>
    (
      await seeded.database.admin.query<Record<string, Buffer | string | number | null>>(
        "select * from custody_keys where id = $1",
        [keyId],
      )
    ).rows[0] ?? {};
  const flip = (keyId: string, column: string) =>
    seeded.database.admin.query(
      `update custody_keys set ${column} = set_byte(${column}, 0, get_byte(${column}, 0) # 1) where id = $1`,
      [keyId],
    );
  const code = async (attempt: Promise<unknown>) => {
    try {
      await attempt;
    } catch (error) {
      return error instanceof KeystoreError ? error.code : `other: ${String(error)}`;
    }
    return "signed";
  };

  it("generated_key_never_leaves_custody", async () => {
    // The module is given a fixed source, so the test knows the bytes it drew: the seed, then the data key.
    const [seed, dataKey] = fixedCalls(1, [32, 32]);
    const made = await generateKey(
      seeded.db,
      wrapper,
      fixedSource(1),
      { organisationId: carrierOrg, purpose: "carrier_member" },
      NOW,
    );

    // Only an ID and a key hash come back, and the hash is the one the chain will know the key by.
    expect(Object.keys(made).sort()).toEqual(["keyHash", "keyId"]);
    const pkcs8 = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed ?? Buffer.alloc(0),
    ]);
    const spki = createPublicKey(createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })).export({
      format: "der",
      type: "spki",
    });
    const publicKey = spki.subarray(spki.length - 32);
    expect(made.keyHash).toBe(hex(blake2b224(publicKey)));

    // The database holds ciphertext: neither the seed nor the data key, in any spelling.
    const stored = await row(made.keyId);
    expect(stored.public_key).toBe(hex(publicKey));
    expect((stored.ciphertext as Buffer).length).toBe(32);
    const everything = await dumpEverything(seeded.database.admin);
    for (const secret of [seed, dataKey, TEST_MASTER_KEY])
      for (const spelling of [
        secret?.toString("hex"),
        secret?.toString("base64"),
        secret?.toString("base64url"),
      ])
        expect(everything).not.toContain(spelling);

    // What the rest of the API can call has no way to get a key out.
    const names = Object.keys(custodyApi);
    expect(names.sort()).toEqual([
      "CustodyRefusal",
      "DEFAULT_MAX_FEE_LOVELACE",
      "REFUSALS",
      "SEED_CUSTODY_KEYS",
      // Reads a bech32 address into bytes: no key is involved (the chain reader of #33 uses it).
      "addressToHex",
      // Public key hashes of the carriers' member keys, and which organisation each belongs to.
      "carrierMemberKeys",
      "createCustody",
      "keyHashOf",
      // Whose key a key hash is: an organisation ID comes back (the event feed of #33 uses it).
      "organisationOfKeyHash",
      "seedCustodyKeys",
    ]);
    expect(names.filter((name) => /export|decrypt|open|unwrap|private|secret|seed$/i.test(name))).toEqual([]);
  });

  it("signs with the stored key, and the signature verifies under the stored public key", async () => {
    const made = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    const signature = await signWithKey(seeded.db, wrapper, made.keyId, DIGEST);
    expect(Object.keys(signature).sort()).toEqual(["publicKey", "signature"]);
    expect(signature.signature).toMatch(/^[0-9a-f]{128}$/);
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(signature.publicKey, "hex"),
    ]);
    const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(verify(null, DIGEST, publicKey, Buffer.from(signature.signature, "hex"))).toBe(true);
    expect(hex(blake2b224(Buffer.from(signature.publicKey, "hex")))).toBe(made.keyHash);
    // Deterministic: the same hash gives the same signature.
    expect((await signWithKey(seeded.db, wrapper, made.keyId, DIGEST)).signature).toBe(signature.signature);
    // It signs a 32-byte hash and nothing else.
    await expect(signWithKey(seeded.db, wrapper, made.keyId, Buffer.alloc(31))).rejects.toThrow(RangeError);
    await expect(
      signWithKey(seeded.db, wrapper, made.keyId, Buffer.from("a whole transaction, not a hash of one")),
    ).rejects.toThrow(RangeError);
  });

  it("tampered_ciphertext_fails", async () => {
    for (const [column, expected] of [
      ["ciphertext", "cannot-open"],
      ["iv", "cannot-open"],
      ["auth_tag", "cannot-open"],
      ["wrapped_dek", "cannot-unwrap"],
      ["dek_iv", "cannot-unwrap"],
      ["dek_auth_tag", "cannot-unwrap"],
    ] as const) {
      const made = await generateKey(
        seeded.db,
        wrapper,
        nextSource(),
        { organisationId: exporterOrg, purpose: "holder" },
        NOW,
      );
      expect(await code(signWithKey(seeded.db, wrapper, made.keyId, DIGEST)), column).toBe("signed");
      await flip(made.keyId, column);
      expect(await code(signWithKey(seeded.db, wrapper, made.keyId, DIGEST)), column).toBe(expected);
    }
  });

  it("wrong_master_key_fails", async () => {
    const made = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    expect(await code(signWithKey(seeded.db, envKeyWrapper(OTHER_MASTER_KEY, 1), made.keyId, DIGEST))).toBe(
      "cannot-unwrap",
    );
    // The right key under another version number is not the key this row was wrapped with.
    expect(await code(signWithKey(seeded.db, envKeyWrapper(TEST_MASTER_KEY, 2), made.keyId, DIGEST))).toBe(
      "cannot-unwrap",
    );
    expect(await code(signWithKey(seeded.db, wrapper, made.keyId, DIGEST))).toBe("signed");
  });

  it("aad_binds_row", async () => {
    const a = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    const b = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: carrierOrg, purpose: "carrier_member" },
      NOW,
    );

    // The sealed key of A copied whole into B's row: it does not open there.
    await seeded.database.admin.query(
      `update custody_keys b set ciphertext = a.ciphertext, iv = a.iv, auth_tag = a.auth_tag, wrapped_dek = a.wrapped_dek, dek_iv = a.dek_iv, dek_auth_tag = a.dek_auth_tag
       from custody_keys a where a.id = $1 and b.id = $2`,
      [a.keyId, b.keyId],
    );
    expect(await code(signWithKey(seeded.db, wrapper, b.keyId, DIGEST))).toBe("cannot-unwrap");
    expect(await code(signWithKey(seeded.db, wrapper, a.keyId, DIGEST))).toBe("signed");

    // A's row given to another organisation, or another purpose: the key does not open for them.
    await seeded.database.admin.query("update custody_keys set organisation_id = $2 where id = $1", [
      a.keyId,
      carrierOrg,
    ]);
    expect(await code(signWithKey(seeded.db, wrapper, a.keyId, DIGEST))).toBe("cannot-open");
    await seeded.database.admin.query(
      "update custody_keys set organisation_id = $2, purpose = 'carrier_member' where id = $1",
      [a.keyId, exporterOrg],
    );
    expect(await code(signWithKey(seeded.db, wrapper, a.keyId, DIGEST))).toBe("cannot-open");
    await seeded.database.admin.query("update custody_keys set purpose = 'holder' where id = $1", [a.keyId]);
    expect(await code(signWithKey(seeded.db, wrapper, a.keyId, DIGEST))).toBe("signed");
  });

  it("refuses a key whose public half was swapped, a disabled key and an unknown one", async () => {
    const a = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    await seeded.database.admin.query("update custody_keys set public_key = $2 where id = $1", [
      a.keyId,
      "ab".repeat(32),
    ]);
    expect(await code(signWithKey(seeded.db, wrapper, a.keyId, DIGEST))).toBe("key-mismatch");

    const b = await generateKey(
      seeded.db,
      wrapper,
      nextSource(),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    await seeded.database.admin.query("update custody_keys set disabled_at = now() where id = $1", [b.keyId]);
    expect(await code(signWithKey(seeded.db, wrapper, b.keyId, DIGEST))).toBe("key-disabled");
    expect(await code(signWithKey(seeded.db, wrapper, "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c", DIGEST))).toBe(
      "key-not-found",
    );
  });

  it("never puts key bytes in an error", async () => {
    const [seed] = fixedCalls(2, [32]);
    const made = await generateKey(
      seeded.db,
      wrapper,
      fixedSource(2),
      { organisationId: exporterOrg, purpose: "holder" },
      NOW,
    );
    await flip(made.keyId, "auth_tag");
    try {
      await signWithKey(seeded.db, wrapper, made.keyId, DIGEST);
      expect.unreachable();
    } catch (error) {
      const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
      expect(text).not.toContain(seed?.toString("hex"));
      expect(text).not.toContain(TEST_MASTER_KEY.toString("hex"));
      expect((error as Error).message).toBe("custody key: cannot-open");
    }
  });
});
