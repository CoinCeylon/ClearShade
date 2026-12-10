/*
 * The key store: Ed25519 signing keys for carriers and exporters, held encrypted (DESIGN §8.4).
 *
 * Envelope encryption. Each key has a data key of its own (32 random bytes). The private key is
 * sealed with the data key, and the data key is wrapped by a `KeyWrapper`: here the master key from
 * the environment, in production a cloud KMS. Both seals are AES-256-GCM, and both are bound to
 * their row by additional data, so that ciphertext copied into another row does not open:
 *
 *   the private key   custody:v1:<keyId>:<organisationId>:<purpose>
 *   the data key      custody-dek:v1:<keyId>:<masterKeyVersion>
 *
 * Nothing here returns a private key or a data key. `generateKey` returns an ID and a key hash;
 * `signWithKey` returns a signature. A key is decrypted for one signature and the buffers that held
 * it are overwritten at once (README, "Custody": what that does and does not guarantee in Node).
 */
import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  randomUUID,
  sign as signBytes,
  type KeyObject,
} from "node:crypto";

import { blake2b224, hex } from "@clearshade/shared";
import { eq } from "drizzle-orm";

import type { RandomBytes } from "../auth/api-keys.js";
import type { Db } from "../db/client.js";
import { custodyKeys } from "../db/schema.js";
import type { KeyWrapper, WrappedKey } from "./ports.js";

export type KeyPurpose = (typeof custodyKeys.$inferSelect)["purpose"];

/** A key cannot be used. The message never says more than which step failed. */
export class KeystoreError extends Error {
  override name = "KeystoreError";
  constructor(
    readonly code: "key-not-found" | "key-disabled" | "cannot-unwrap" | "cannot-open" | "key-mismatch",
  ) {
    super(`custody key: ${code}`);
  }
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
/** PKCS #8 for an Ed25519 private key: these 16 bytes, then the 32-byte seed. */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");

export type Sealed = { iv: Buffer; ciphertext: Buffer; tag: Buffer };

function take(random: RandomBytes, size: number): Buffer {
  const bytes = Buffer.from(random(size));
  if (bytes.length !== size)
    throw new RangeError(`the random source gave ${bytes.length} bytes, not ${size}`);
  return bytes;
}

/** AES-256-GCM. `aad` is authenticated and not stored: the reader must supply the same. */
export function seal(key: Buffer, plaintext: Buffer, aad: Buffer, random: RandomBytes): Sealed {
  if (key.length !== KEY_BYTES) throw new RangeError("a sealing key is 32 bytes");
  const iv = take(random, IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ciphertext, tag: cipher.getAuthTag() };
}

/** Throws if the key, the additional data or any byte of the box is not what was sealed. */
export function open(key: Buffer, box: Sealed, aad: Buffer): Buffer {
  if (key.length !== KEY_BYTES) throw new RangeError("a sealing key is 32 bytes");
  if (box.iv.length !== IV_BYTES || box.tag.length !== 16) throw new RangeError("the box is malformed");
  const decipher = createDecipheriv("aes-256-gcm", key, box.iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(box.tag);
  return Buffer.concat([decipher.update(box.ciphertext), decipher.final()]);
}

/**
 * Wraps data keys with a master key from the environment: the stand-in for a cloud KMS. It keeps a
 * copy of the master key of its own, so the caller's buffer can be cleared.
 */
export function envKeyWrapper(
  masterKey: Uint8Array,
  version: number,
  random: RandomBytes = randomBytes,
): KeyWrapper {
  if (masterKey.length !== KEY_BYTES) throw new RangeError("the custody master key is 32 bytes");
  if (!Number.isInteger(version) || version < 1)
    throw new RangeError("the master key version is a whole number from 1");
  const master = Buffer.from(masterKey);
  return {
    version,
    wrap: (dataKey, aad) => {
      const box = seal(master, dataKey, aad, random);
      return { wrapped: box.ciphertext, iv: box.iv, tag: box.tag, version };
    },
    unwrap: (wrapped: WrappedKey, aad) => {
      if (wrapped.version !== version) throw new KeystoreError("cannot-unwrap");
      return open(master, { iv: wrapped.iv, ciphertext: wrapped.wrapped, tag: wrapped.tag }, aad);
    },
  };
}

const keyAad = (keyId: string, organisationId: string, purpose: KeyPurpose) =>
  Buffer.from(`custody:v1:${keyId}:${organisationId}:${purpose}`);
const dataKeyAad = (keyId: string, version: number) => Buffer.from(`custody-dek:v1:${keyId}:${version}`);

/** The key object for a seed, and its public key. The DER buffer it is built from is cleared here. */
function keyPair(seed: Buffer): { privateKey: KeyObject; publicKey: Buffer } {
  const der = Buffer.concat([PKCS8_ED25519, seed]);
  try {
    const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    return { privateKey, publicKey: Buffer.from(spki.subarray(spki.length - KEY_BYTES)) };
  } finally {
    der.fill(0);
  }
}

export type NewKey = { keyId: string; keyHash: string };

/**
 * Makes a key, stores it sealed, and returns its ID and key hash: nothing else. The seed comes from
 * `random`, so tests use a fixed source and no real key is ever made by a test.
 */
export async function generateKey(
  db: Db,
  wrapper: KeyWrapper,
  random: RandomBytes,
  owner: { organisationId: string; purpose: KeyPurpose },
  now: Date,
): Promise<NewKey> {
  const keyId = randomUUID();
  const seed = take(random, KEY_BYTES);
  const dataKey = take(random, KEY_BYTES);
  try {
    const { publicKey } = keyPair(seed);
    const keyHash = hex(blake2b224(publicKey));
    const box = seal(dataKey, seed, keyAad(keyId, owner.organisationId, owner.purpose), random);
    const wrapped = wrapper.wrap(dataKey, dataKeyAad(keyId, wrapper.version));
    await db.insert(custodyKeys).values({
      id: keyId,
      organisationId: owner.organisationId,
      purpose: owner.purpose,
      keyHash,
      publicKey: hex(publicKey),
      ciphertext: box.ciphertext,
      iv: box.iv,
      authTag: box.tag,
      wrappedDek: wrapped.wrapped,
      dekIv: wrapped.iv,
      dekAuthTag: wrapped.tag,
      masterKeyVersion: wrapped.version,
      createdAt: now,
    });
    return { keyId, keyHash };
  } finally {
    seed.fill(0);
    dataKey.fill(0);
  }
}

export type KeySignature = { publicKey: string; signature: string };

/**
 * Signs 32 bytes (a transaction body hash) with a stored key. The key is decrypted for this one
 * signature. Throws `KeystoreError` if the key is missing, disabled, or does not open: with the
 * wrong master key, after any byte of its row changed, or when the row is not the one it was
 * sealed for.
 */
export async function signWithKey(
  db: Db,
  wrapper: KeyWrapper,
  keyId: string,
  digest: Uint8Array,
): Promise<KeySignature> {
  if (digest.length !== 32) throw new RangeError("custody signs a 32-byte hash and nothing else");
  const [row] = await db.select().from(custodyKeys).where(eq(custodyKeys.id, keyId));
  if (row === undefined) throw new KeystoreError("key-not-found");
  if (row.disabledAt !== null) throw new KeystoreError("key-disabled");

  let dataKey: Buffer | undefined;
  let seed: Buffer | undefined;
  try {
    try {
      dataKey = wrapper.unwrap(
        { wrapped: row.wrappedDek, iv: row.dekIv, tag: row.dekAuthTag, version: row.masterKeyVersion },
        dataKeyAad(row.id, row.masterKeyVersion),
      );
    } catch {
      throw new KeystoreError("cannot-unwrap");
    }
    try {
      seed = open(
        dataKey,
        { iv: row.iv, ciphertext: row.ciphertext, tag: row.authTag },
        keyAad(row.id, row.organisationId, row.purpose),
      );
    } catch {
      throw new KeystoreError("cannot-open");
    }
    const { privateKey, publicKey } = keyPair(seed);
    // The public half is not secret, but it must be the one the chain knows this key by.
    if (hex(publicKey) !== row.publicKey || hex(blake2b224(publicKey)) !== row.keyHash)
      throw new KeystoreError("key-mismatch");
    return { publicKey: row.publicKey, signature: hex(signBytes(null, digest, privateKey)) };
  } finally {
    dataKey?.fill(0);
    seed?.fill(0);
  }
}
