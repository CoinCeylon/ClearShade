import { blake2b224 } from "@clearshade/shared";

import {
  asArray,
  asBytes,
  asNumberedMap,
  asSet,
  bytesToHex,
  CborError,
  decodeCbor,
  hexToBytes,
  type Cbor,
} from "../cardano/cbor";
import { cbor } from "../cardano/write";

/*
 * Reads what an admin pastes after signing a registry update outside this app (issue #57).
 *
 * A witness is a verification key and a signature. Both are public: this app never asks for, and
 * has no field for, a private key or a seed phrase. Two forms are read:
 *   - a transaction witness set, `{ 0: [[key, signature], ...] }`, as a wallet's `signTx` gives;
 *   - one key witness, `[0, [key, signature]]`, as `cardano-cli transaction witness` writes;
 * each as hexadecimal, or as the JSON file a tool wraps it in (`{ "cborHex": "..." }`).
 *
 * What is sent on is a witness set written here from the keys and signatures that were read, so
 * nothing else that was pasted travels with them.
 *
 * What this does NOT do: it does not verify the signature. It works out which key hash the
 * verification key belongs to, so the page can say whose signature this claims to be. Whether the
 * signature is that key's, over this transaction, is checked by the platform, and by Cardano.
 */

export type KeyWitness = {
  /** The verification key, 32 bytes, and the signature, 64 bytes: hexadecimal. */
  vkey: string;
  signature: string;
  /** The key hash Cardano gives the verification key: Blake2b-224. */
  keyHash: string;
};

export type WitnessRefusal =
  /** Nothing was pasted. */
  | "empty"
  /** Not hexadecimal CBOR, nor a JSON file holding it. */
  | "unreadable"
  /** CBOR, but neither a witness set nor one key witness. */
  | "not-a-witness"
  /** A witness set that also holds scripts, datums or redeemers. An admin's holds keys only. */
  | "more-than-keys"
  /** A witness set without a key witness. */
  | "no-signature"
  /** It looks like a whole transaction. Only the witness is wanted. */
  | "transaction";

export class WitnessError extends Error {
  override name = "WitnessError";
  constructor(readonly code: WitnessRefusal) {
    super(code);
  }
}
const refuse = (code: WitnessRefusal): never => {
  throw new WitnessError(code);
};

/** Longer than any witness of a few admins is. */
const MAX_LENGTH = 20_000;

function hexOf(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return refuse("empty");
  if (trimmed.length > MAX_LENGTH) return refuse("unreadable");
  let hex = trimmed;
  if (trimmed.startsWith("{")) {
    let file: unknown;
    try {
      file = JSON.parse(trimmed);
    } catch {
      return refuse("unreadable");
    }
    const inner = (file as { cborHex?: unknown } | null)?.cborHex;
    if (typeof inner !== "string") return refuse("unreadable");
    hex = inner.trim();
  }
  hex = hex.replace(/\s+/g, "").toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) return refuse("unreadable");
  return hex;
}

function keyWitness(item: Cbor): KeyWitness {
  const parts = asArray(item, "key witness");
  if (parts.length !== 2) throw new CborError("key witness: expected a key and a signature");
  const vkey = asBytes(parts[0], "verification key", 32);
  const signature = asBytes(parts[1], "signature", 64);
  return { vkey: bytesToHex(vkey), signature: bytesToHex(signature), keyHash: bytesToHex(blake2b224(vkey)) };
}

function witnessesOf(item: Cbor): KeyWitness[] {
  if (item.kind === "map") {
    const set = asNumberedMap(item, "witness set");
    if ([...set.keys()].some((key) => key !== 0)) return refuse("more-than-keys");
    const keys = set.get(0);
    if (keys === undefined) return refuse("no-signature");
    const witnesses = asSet(keys, "key witnesses").map(keyWitness);
    return witnesses.length === 0 ? refuse("no-signature") : witnesses;
  }
  if (item.kind === "array") {
    // A transaction is `[body, witnesses, valid, auxiliary data]`: its first part is a map.
    if (item.items.length === 4 && item.items[0]?.kind === "map") return refuse("transaction");
    const [kind, witness, ...rest] = item.items;
    if (rest.length === 0 && kind?.kind === "uint" && kind.value === 0n && witness !== undefined)
      return [keyWitness(witness)];
  }
  return refuse("not-a-witness");
}

/** The key witnesses in what was pasted, and a witness set holding exactly those. */
export function readWitness(text: string): { witnesses: KeyWitness[]; witnessSet: string } {
  const hex = hexOf(text);
  let witnesses: KeyWitness[];
  try {
    witnesses = witnessesOf(decodeCbor(hexToBytes(hex)));
  } catch (error) {
    if (error instanceof CborError) return refuse("not-a-witness");
    throw error;
  }
  // The same key twice is one signature.
  const seen = new Set<string>();
  witnesses = witnesses.filter((witness) => !seen.has(witness.vkey) && seen.add(witness.vkey));
  return { witnesses, witnessSet: writeWitnessSet(witnesses) };
}

export function writeWitnessSet(witnesses: Pick<KeyWitness, "vkey" | "signature">[]): string {
  return bytesToHex(
    cbor.map([
      [
        cbor.uint(0),
        cbor.array(
          witnesses.map((witness) => cbor.array([cbor.bytes(witness.vkey), cbor.bytes(witness.signature)])),
        ),
      ],
    ]),
  );
}

/** Why what was pasted was not taken, in a sentence. */
export function explainWitnessRefusal(code: WitnessRefusal): string {
  switch (code) {
    case "empty":
      return "Paste the witness first.";
    case "unreadable":
      return "This is not a witness: expected hexadecimal, or the JSON file the signing tool wrote.";
    case "not-a-witness":
      return "This is not a witness: expected a verification key and a signature.";
    case "more-than-keys":
      return "This witness set holds more than keys and signatures. Paste only the admin’s own witness.";
    case "no-signature":
      return "This witness set holds no signature.";
    case "transaction":
      return "This is a whole transaction. Paste only the witness the signing tool printed.";
  }
}
