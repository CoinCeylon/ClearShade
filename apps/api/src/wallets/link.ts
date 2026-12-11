/*
 * Linking an organisation's own wallet (#43, #47): proof that whoever is signed in controls the
 * wallet's payment key.
 *
 * The server gives a nonce. The wallet signs one line of text that holds the organisation, the
 * address and the nonce (CIP-30 `signData`, which makes a CIP-8 signature: a COSE_Sign1 with a
 * COSE_Key beside it). This file checks that signature. What is checked, and why it is enough:
 *
 *   - the signature is Ed25519 over the COSE `Sig_structure`, by the public key in the COSE_Key;
 *   - the signed payload is exactly the line this server would write for this organisation, this
 *     address and a nonce it issued in the last few minutes: no other sentence can be linked;
 *   - the address in the signed headers is the address named, and the public key's hash is that
 *     address's payment key: the key that signed is the key that spends from the address.
 *
 * A data signature is not a transaction signature: CIP-8 signs a structure that begins with the
 * text "Signature1", which no transaction body hash is. So a link cannot be replayed as a spend,
 * nor a spend as a link.
 *
 * Only the key's hash and the address are kept. Both are public on Cardano.
 */
import { createHmac, createPublicKey, timingSafeEqual, verify } from "node:crypto";

import { blake2b224, hex } from "@clearshade/shared";

import { addressToHex } from "../custody/index.js";

export class WalletLinkError extends Error {
  override name = "WalletLinkError";
  constructor(
    readonly code: "bad-address" | "bad-signature" | "wrong-message" | "wrong-key" | "expired",
    message: string,
  ) {
    super(message);
  }
}

/** How long a nonce is good for: the five-minute period it was issued in, and the one after. */
export const NONCE_PERIOD_MS = 5 * 60_000;

/** The line the wallet signs. The web app writes the same line (apps/web/lib/api/wallet.ts). */
export const linkMessage = (organisationId: string, address: string, nonce: string): string =>
  `ClearShade: link wallet ${address} to organisation ${organisationId}. Nonce: ${nonce}`;

/** The payment key hash of a test-network address of a key, or undefined for a script's or a malformed one. */
export function paymentKeyHashOf(address: string): string | undefined {
  let bytes: string;
  try {
    bytes = addressToHex(address);
  } catch {
    return undefined;
  }
  // The header's high four bits: 0, 2, 4 and 6 are addresses whose payment part is a key.
  const kind = Number.parseInt(bytes[0] ?? "f", 16);
  return [0, 2, 4, 6].includes(kind) && bytes.length >= 58 ? bytes.slice(2, 58) : undefined;
}

/**
 * The nonce for an organisation and an address in a period. Nothing is stored: the same inputs
 * give the same nonce, and nobody without the server's secret can make one.
 */
function nonceFor(secret: Uint8Array, organisationId: string, address: string, period: number): string {
  return createHmac("sha256", secret)
    .update(`clearshade:wallet-link\n${organisationId}\n${address}\n${period}`)
    .digest("hex")
    .slice(0, 32);
}

export function issueNonce(secret: Uint8Array, organisationId: string, address: string, now: Date) {
  const period = Math.floor(now.getTime() / NONCE_PERIOD_MS);
  return {
    nonce: nonceFor(secret, organisationId, address, period),
    // Good until the end of the next period.
    expiresAt: new Date((period + 2) * NONCE_PERIOD_MS),
  };
}

function nonceIsCurrent(
  secret: Uint8Array,
  organisationId: string,
  address: string,
  nonce: string,
  now: Date,
) {
  const period = Math.floor(now.getTime() / NONCE_PERIOD_MS);
  return [period, period - 1].some((candidate) => {
    const expected = Buffer.from(nonceFor(secret, organisationId, address, candidate));
    const given = Buffer.from(nonce);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

// --- The little CBOR a COSE structure is made of -------------------------------------------------

type Cbor = number | bigint | string | Uint8Array | Cbor[] | Map<Cbor, Cbor> | boolean | null;

const MAX_COSE_BYTES = 2048;

function decode(bytes: Uint8Array): Cbor {
  let at = 0;
  const fail = () => new WalletLinkError("bad-signature", "the signature is not a CIP-8 signature");
  const argument = (info: number): number => {
    if (info < 24) return info;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : 0;
    if (size === 0 || at + size > bytes.length) throw fail();
    let value = 0;
    for (let index = 0; index < size; index += 1) value = value * 256 + (bytes[at + index] ?? 0);
    at += size;
    return value;
  };
  const item = (depth: number): Cbor => {
    if (depth > 8 || at >= bytes.length) throw fail();
    const first = bytes[at] ?? 0;
    at += 1;
    const major = first >> 5;
    const info = first & 31;
    if (major === 7) {
      if (info === 20) return false;
      if (info === 21) return true;
      if (info === 22) return null;
      throw fail();
    }
    const value = argument(info);
    switch (major) {
      case 0:
        return value;
      case 1:
        return -1 - value;
      case 2:
      case 3: {
        if (at + value > bytes.length) throw fail();
        const slice = bytes.subarray(at, at + value);
        at += value;
        return major === 2 ? slice : Buffer.from(slice).toString("utf8");
      }
      case 4:
        return Array.from({ length: value }, () => item(depth + 1));
      case 5: {
        const map = new Map<Cbor, Cbor>();
        for (let index = 0; index < value; index += 1) map.set(item(depth + 1), item(depth + 1));
        return map;
      }
      default:
        // A tag (COSE_Sign1 may carry tag 18): the tagged item is what matters.
        return item(depth + 1);
    }
  };
  const value = item(0);
  if (at !== bytes.length) throw fail();
  return value;
}

const bstrHead = (length: number): Uint8Array =>
  length < 24
    ? Uint8Array.of(0x40 | length)
    : length < 256
      ? Uint8Array.of(0x58, length)
      : Uint8Array.of(0x59, length >> 8, length & 0xff);

const fromHex = (text: string): Uint8Array => {
  if (!/^(?:[0-9a-f]{2})+$/.test(text) || text.length / 2 > MAX_COSE_BYTES)
    throw new WalletLinkError("bad-signature", "the signature is not a CIP-8 signature");
  return Buffer.from(text, "hex");
};

export type WalletProof = {
  organisationId: string;
  address: string;
  nonce: string;
  /** COSE_Sign1, in hexadecimal. */
  signature: string;
  /** COSE_Key, in hexadecimal. */
  key: string;
};

/**
 * Checks a wallet's proof and returns the payment key hash it proves control of.
 * @throws WalletLinkError naming which check failed; never anything of the signature itself
 */
export function verifyWalletProof(secret: Uint8Array, proof: WalletProof, now: Date): string {
  const keyHash = paymentKeyHashOf(proof.address);
  if (keyHash === undefined) throw new WalletLinkError("bad-address", "not a test-network address of a key");
  if (!nonceIsCurrent(secret, proof.organisationId, proof.address, proof.nonce, now))
    throw new WalletLinkError("expired", "the nonce is not one this server issued for this wallet lately");

  const bad = () => new WalletLinkError("bad-signature", "the signature is not a CIP-8 signature");
  const sign1 = decode(fromHex(proof.signature));
  if (!Array.isArray(sign1) || sign1.length !== 4) throw bad();
  const [protectedBytes, unprotected, payload, signature] = sign1;
  if (
    !(protectedBytes instanceof Uint8Array) ||
    !(payload instanceof Uint8Array) ||
    !(signature instanceof Uint8Array)
  )
    throw bad();
  if (signature.length !== 64) throw bad();
  const headers = decode(protectedBytes);
  if (!(headers instanceof Map) || headers.get(1) !== -8) throw bad();
  // A wallet may sign the hash of a long payload instead of the payload. This line is short: it is never hashed.
  if (unprotected instanceof Map && unprotected.get("hashed") === true) throw bad();

  const coseKey = decode(fromHex(proof.key));
  const publicKey = coseKey instanceof Map ? coseKey.get(-2) : undefined;
  if (
    !(coseKey instanceof Map) ||
    coseKey.get(1) !== 1 ||
    !(publicKey instanceof Uint8Array) ||
    publicKey.length !== 32
  )
    throw bad();

  // The key that signed is the address's payment key, and the address signed for is the one named.
  const headerAddress = headers.get("address");
  if (!(headerAddress instanceof Uint8Array) || hex(headerAddress) !== addressToHex(proof.address))
    throw new WalletLinkError("wrong-key", "the signature is for another address");
  if (hex(blake2b224(publicKey)) !== keyHash)
    throw new WalletLinkError("wrong-key", "the key that signed is not the address's payment key");

  // What was signed is exactly this server's line for this organisation, address and nonce.
  const expected = Buffer.from(linkMessage(proof.organisationId, proof.address, proof.nonce), "utf8");
  if (payload.length !== expected.length || !timingSafeEqual(Buffer.from(payload), expected))
    throw new WalletLinkError("wrong-message", "the wallet signed another text");

  // Sig_structure = ["Signature1", protected, external_aad (empty), payload], as CBOR.
  const structure = Buffer.concat([
    Uint8Array.of(0x84, 0x6a),
    Buffer.from("Signature1", "utf8"),
    bstrHead(protectedBytes.length),
    protectedBytes,
    Uint8Array.of(0x40),
    bstrHead(payload.length),
    payload,
  ]);
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey]),
    format: "der",
    type: "spki",
  });
  if (!verify(null, structure, key, signature)) throw bad();
  return keyHash;
}
