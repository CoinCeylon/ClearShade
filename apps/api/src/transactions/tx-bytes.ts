/*
 * A transaction's bytes, as far as the transaction service touches them (issue #32).
 *
 * The service never decodes and re-encodes a transaction. A transaction is the CBOR array
 * `[body, witness_set, is_valid, auxiliary_data]`; this file finds where each of the four items
 * begins and ends, hashes the body's own bytes, and writes key witnesses into the witness set
 * while copying every other byte as it is. Re-encoding a body can change its bytes, and with them
 * its hash and every signature made over it.
 *
 * What it reads: the heads of CBOR items (to step over them), and a witness set's key witnesses
 * (`{ 0: [[vkey, signature], …] }`, with or without the set tag 258). Nothing else is interpreted.
 */
import { createPublicKey, verify } from "node:crypto";

import { blake2b224, blake2b256, hex } from "@clearshade/shared";

export class TxBytesError extends Error {
  override name = "TxBytesError";
}

const HEX = /^(?:[0-9a-f]{2})+$/;
/** A transaction is at most 16 KiB on Cardano; anything far beyond that is not one. */
const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 64;

function bytesOf(cborHex: string, what: string): Uint8Array {
  if (!HEX.test(cborHex) || cborHex.length / 2 > MAX_BYTES)
    throw new TxBytesError(`${what} is not CBOR in hexadecimal`);
  return Buffer.from(cborHex, "hex");
}

type Head = { major: number; info: number; value: number; next: number; indefinite: boolean };

/** The head of the item at `offset`: its major type, its argument, and where its content starts. */
function head(bytes: Uint8Array, offset: number): Head {
  const first = bytes[offset];
  if (first === undefined) throw new TxBytesError("the CBOR ends in the middle of an item");
  const major = first >> 5;
  const info = first & 31;
  if (info < 24) return { major, info, value: info, next: offset + 1, indefinite: false };
  if (info === 31) return { major, info, value: 0, next: offset + 1, indefinite: true };
  const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0;
  if (size === 0 || offset + 1 + size > bytes.length)
    throw new TxBytesError("a CBOR item has a malformed head");
  let value = 0n;
  for (let index = 0; index < size; index += 1)
    value = (value << 8n) | BigInt(bytes[offset + 1 + index] ?? 0);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    // Only a number may be this large; as a length it is nonsense.
    if (major > 1) throw new TxBytesError("a CBOR length is out of range");
    return { major, info, value: Number.MAX_SAFE_INTEGER, next: offset + 1 + size, indefinite: false };
  }
  return { major, info, value: Number(value), next: offset + 1 + size, indefinite: false };
}

/** Where the item at `offset` ends. Steps over it without interpreting it. */
function itemEnd(bytes: Uint8Array, offset: number, depth = 0): number {
  if (depth > MAX_DEPTH) throw new TxBytesError("the CBOR is nested too deeply");
  const item = head(bytes, offset);
  const BREAK = 0xff;
  switch (item.major) {
    case 0:
    case 1:
      return item.next;
    case 2:
    case 3: {
      if (!item.indefinite) {
        if (item.next + item.value > bytes.length) throw new TxBytesError("a CBOR string runs past the end");
        return item.next + item.value;
      }
      let at = item.next;
      while (bytes[at] !== BREAK) at = itemEnd(bytes, at, depth + 1);
      return at + 1;
    }
    case 4:
    case 5: {
      const per = item.major === 4 ? 1 : 2;
      let at = item.next;
      if (item.indefinite) {
        while (bytes[at] !== BREAK) {
          if (at >= bytes.length) throw new TxBytesError("the CBOR ends in the middle of an item");
          for (let part = 0; part < per; part += 1) at = itemEnd(bytes, at, depth + 1);
        }
        return at + 1;
      }
      for (let index = 0; index < item.value * per; index += 1) at = itemEnd(bytes, at, depth + 1);
      return at;
    }
    case 6:
      return itemEnd(bytes, item.next, depth + 1);
    default:
      // Simple values and floats: the head is the whole item. A break is not an item.
      if (item.indefinite) throw new TxBytesError("a CBOR break where an item should be");
      return item.next;
  }
}

/** The four items of a transaction, each as its own bytes. */
export type TxParts = {
  body: Uint8Array;
  witnessSet: Uint8Array;
  isValid: Uint8Array;
  auxiliaryData: Uint8Array;
};

export function splitTransaction(txCbor: string): TxParts {
  const bytes = bytesOf(txCbor, "the transaction");
  const outer = head(bytes, 0);
  if (outer.major !== 4 || outer.indefinite || outer.value !== 4)
    throw new TxBytesError("a transaction is a CBOR array of four items");
  const ends: number[] = [];
  let at = outer.next;
  for (let index = 0; index < 4; index += 1) {
    at = itemEnd(bytes, at);
    ends.push(at);
  }
  if (at !== bytes.length) throw new TxBytesError("bytes follow the transaction");
  const [bodyEnd = 0, witnessEnd = 0, validEnd = 0] = ends;
  const body = bytes.subarray(outer.next, bodyEnd);
  if (head(body, 0).major !== 5) throw new TxBytesError("a transaction's body is a CBOR map");
  return {
    body,
    witnessSet: bytes.subarray(bodyEnd, witnessEnd),
    isValid: bytes.subarray(witnessEnd, validEnd),
    auxiliaryData: bytes.subarray(validEnd, at),
  };
}

/** The transaction's ID: blake2b-256 of the body's bytes exactly as they are in the transaction. */
export function bodyHashOf(txCbor: string): string {
  return hex(blake2b256(splitTransaction(txCbor).body));
}

/** A key witness: the 32-byte public key and its 64-byte signature over the transaction's ID. */
export type KeyWitness = { publicKey: string; signature: string };

export const keyHashOf = (publicKey: string): string => hex(blake2b224(Buffer.from(publicKey, "hex")));

type Entry = { key: number; raw: Uint8Array; valueAt: number };

/** The entries of a witness set map: each key with the raw bytes of its key and value. */
function witnessEntries(witnessSet: Uint8Array): Entry[] {
  const map = head(witnessSet, 0);
  if (map.major !== 5 || map.indefinite)
    throw new TxBytesError("a witness set is a CBOR map of definite length");
  const entries: Entry[] = [];
  let at = map.next;
  for (let index = 0; index < map.value; index += 1) {
    const key = head(witnessSet, at);
    if (key.major !== 0) throw new TxBytesError("a witness set's keys are small numbers");
    const end = itemEnd(witnessSet, key.next);
    entries.push({ key: key.value, raw: witnessSet.subarray(at, end), valueAt: key.next - at });
    at = end;
  }
  if (at !== witnessSet.length) throw new TxBytesError("bytes follow the witness set");
  if (new Set(entries.map((entry) => entry.key)).size !== entries.length)
    throw new TxBytesError("a witness set names a key twice");
  return entries;
}

/** The key witnesses of the value of entry 0: `[[vkey, signature], …]`, with or without the set tag. */
function keyWitnessesIn(value: Uint8Array): KeyWitness[] {
  let list = head(value, 0);
  let at = list.next;
  if (list.major === 6) {
    if (list.value !== 258) throw new TxBytesError("the key witnesses carry an unknown tag");
    list = head(value, at);
    at = list.next;
  }
  if (list.major !== 4 || list.indefinite) throw new TxBytesError("the key witnesses are a CBOR array");
  const witnesses: KeyWitness[] = [];
  for (let index = 0; index < list.value; index += 1) {
    const pair = head(value, at);
    if (pair.major !== 4 || pair.indefinite || pair.value !== 2)
      throw new TxBytesError("a key witness is a pair");
    const key = head(value, pair.next);
    if (key.major !== 2 || key.indefinite || key.value !== 32)
      throw new TxBytesError("a public key is 32 bytes");
    const signature = head(value, key.next + 32);
    if (signature.major !== 2 || signature.indefinite || signature.value !== 64)
      throw new TxBytesError("a signature is 64 bytes");
    witnesses.push({
      publicKey: hex(value.subarray(key.next, key.next + 32)),
      signature: hex(value.subarray(signature.next, signature.next + 64)),
    });
    at = signature.next + 64;
  }
  if (at !== value.length) throw new TxBytesError("bytes follow the key witnesses");
  return witnesses;
}

/**
 * The key witnesses of a witness set sent from outside (what a CIP-30 wallet or a bank node
 * returns from a partial signature). Anything but key witnesses in it is refused: nobody adds a
 * script, a datum or a redeemer to a transaction the platform built.
 */
export function readWitnessSet(witnessSetCbor: string): KeyWitness[] {
  const entries = witnessEntries(bytesOf(witnessSetCbor, "the witness set"));
  if (entries.some((entry) => entry.key !== 0)) throw new TxBytesError("only key witnesses may be sent");
  const [only] = entries;
  if (only === undefined) throw new TxBytesError("the witness set holds no key witness");
  const found = keyWitnessesIn(only.raw.subarray(only.valueAt));
  if (found.length === 0 || found.length > 16)
    throw new TxBytesError("a witness set holds 1 to 16 key witnesses");
  return found;
}

/** The key witnesses a transaction carries now. */
export function witnessesOf(txCbor: string): KeyWitness[] {
  const zero = witnessEntries(splitTransaction(txCbor).witnessSet).find((entry) => entry.key === 0);
  return zero === undefined ? [] : keyWitnessesIn(zero.raw.subarray(zero.valueAt));
}

/** Whether `signature` is this key's Ed25519 signature over the 32-byte transaction ID. */
export function verifyWitness(witness: KeyWitness, txHash: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(witness.publicKey) || !/^[0-9a-f]{128}$/.test(witness.signature)) return false;
  try {
    // An Ed25519 public key in the form Node reads: a fixed 12-byte header, then the 32 key bytes.
    const key = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(witness.publicKey, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(txHash, "hex"), key, Buffer.from(witness.signature, "hex"));
  } catch {
    return false;
  }
}

function headBytes(major: number, value: number): Uint8Array {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 256) return Uint8Array.of((major << 5) | 24, value);
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff);
}

/**
 * The transaction with these key witnesses in its witness set, beside the ones it has. One
 * witness per key: a key that is there already keeps its place. The body, the validity flag, the
 * auxiliary data and every other entry of the witness set (the redeemers) are copied byte for byte.
 */
export function withWitnesses(txCbor: string, added: readonly KeyWitness[]): string {
  const parts = splitTransaction(txCbor);
  const entries = witnessEntries(parts.witnessSet);
  const zero = entries.find((entry) => entry.key === 0);
  const all = zero === undefined ? [] : keyWitnessesIn(zero.raw.subarray(zero.valueAt));
  for (const witness of added)
    if (!all.some((have) => have.publicKey === witness.publicKey)) all.push(witness);
  const others = entries.filter((entry) => entry.key !== 0);
  if (all.length === 0 || all.length > 255)
    throw new TxBytesError("a transaction carries 1 to 255 key witnesses");

  const chunks: Uint8Array[] = [
    Uint8Array.of(0x84),
    parts.body,
    headBytes(5, others.length + 1),
    // Key 0, then the key witnesses as a set (tag 258), as the Conway era writes sets.
    Uint8Array.of(0x00, 0xd9, 0x01, 0x02),
    headBytes(4, all.length),
  ];
  for (const witness of all)
    chunks.push(
      Uint8Array.of(0x82, 0x58, 0x20),
      Buffer.from(witness.publicKey, "hex"),
      Uint8Array.of(0x58, 0x40),
      Buffer.from(witness.signature, "hex"),
    );
  for (const entry of others) chunks.push(entry.raw);
  chunks.push(parts.isValid, parts.auxiliaryData);
  return Buffer.concat(chunks).toString("hex");
}
