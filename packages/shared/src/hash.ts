/** Hash primitives on @noble/hashes (pure JS, browser-safe). */
import { blake2b } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";

import { concat } from "./bytes.js";

/** BLAKE2b with a 32-byte digest of the concatenated parts (Cardano data hashes, commitments). */
export const blake2b256 = (...parts: Uint8Array[]): Uint8Array => blake2b(concat(...parts), { dkLen: 32 });

/** BLAKE2b with a 28-byte digest (Cardano verification-key hash). */
export const blake2b224 = (data: Uint8Array): Uint8Array => blake2b(data, { dkLen: 28 });

/** SHA-256. */
export const sha256 = (data: Uint8Array): Uint8Array => nobleSha256(data);

/** HMAC-SHA-256 of the concatenated parts. */
export const hmacSha256 = (key: Uint8Array, ...parts: Uint8Array[]): Uint8Array =>
  hmac(nobleSha256, key, concat(...parts));
