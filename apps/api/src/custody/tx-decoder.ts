/*
 * Reads a Cardano transaction (Conway era) from its bytes, for the signing policy.
 *
 * Why custody has a reader of its own: what it signs is the hash of the body bytes as they are in
 * the transaction, so the fields it checks must come from those same bytes, read once, by a reader
 * that refuses whatever it does not understand. A general library may skip a field it does not
 * know; here an unknown field is reported, and the policy refuses the transaction.
 *
 * The shapes are those of the ledger's CDDL (conway.cddl): `[body, witness_set, is_valid,
 * auxiliary_data / null]`, the body a map from small integers to fields.
 */
import { blake2b256, hex } from "@clearshade/shared";

import { CborError, readCbor, type CborItem } from "./cbor.js";
import type {
  Asset,
  DecodedOutput,
  DecodedRedeemer,
  DecodedTx,
  OutRef,
  RedeemerPurpose,
  TxDecoder,
} from "./ports.js";

export class TxDecodeError extends Error {
  override name = "TxDecodeError";
}

/** Larger than any transaction the ledger takes (16 KiB on Preprod), with room to spare. */
const MAX_TX_BYTES = 65_536;
const HEX = /^(?:[0-9a-f]{2})+$/;
const SET_TAG = 258n;
const ENCODED_CBOR_TAG = 24n;
const PURPOSES: readonly RedeemerPurpose[] = ["spend", "mint", "cert", "reward", "vote", "propose"];

const fail = (what: string): never => {
  throw new TxDecodeError(what);
};

function uint(item: CborItem, what: string): bigint {
  return item.kind === "uint" ? item.value : fail(`${what} is not an unsigned integer`);
}

function small(item: CborItem, what: string): number {
  const value = uint(item, what);
  return value <= 0xffff_ffffn ? Number(value) : fail(`${what} is out of range`);
}

function bytes(item: CborItem, what: string, length?: number): string {
  if (item.kind !== "bytes") return fail(`${what} is not a byte string`);
  if (length !== undefined && item.value.length !== length) return fail(`${what} is not ${length} bytes`);
  return hex(item.value);
}

function array(item: CborItem, what: string): CborItem[] {
  return item.kind === "array" ? item.items : fail(`${what} is not an array`);
}

/** An array, or the same array inside the set tag (258), which Conway allows for sets. */
function set(item: CborItem, what: string): CborItem[] {
  if (item.kind === "tag")
    return item.tag === SET_TAG ? array(item.item, what) : fail(`${what} has an unknown tag`);
  return array(item, what);
}

/** A map from small integers to fields, each key once. */
function fields(item: CborItem, what: string): Map<number, CborItem> {
  if (item.kind !== "map") return fail(`${what} is not a map`);
  const out = new Map<number, CborItem>();
  for (const [key, value] of item.entries) {
    const name = small(key, `a key of ${what}`);
    if (out.has(name)) fail(`${what} has field ${name} twice`);
    out.set(name, value);
  }
  return out;
}

function outRef(item: CborItem, what: string): OutRef {
  const [txHash, index, ...rest] = array(item, what);
  if (txHash === undefined || index === undefined || rest.length > 0)
    return fail(`${what} is not [hash, index]`);
  return {
    txHash: bytes(txHash, `${what}: the transaction hash`, 32),
    outputIndex: small(index, `${what}: the index`),
  };
}

/** `{ policy => { asset name => quantity } }`, each policy and each name once. */
function assets(item: CborItem, what: string, signed: boolean): Asset[] {
  if (item.kind !== "map") return fail(`${what} is not a map`);
  const out: Asset[] = [];
  const seen = new Set<string>();
  for (const [policy, names] of item.entries) {
    const policyId = bytes(policy, `${what}: a policy ID`, 28);
    if (names.kind !== "map") return fail(`${what}: the assets of a policy are not a map`);
    for (const [name, amount] of names.entries) {
      if (name.kind !== "bytes" || name.value.length > 32)
        return fail(`${what}: an asset name is not up to 32 bytes`);
      const assetName = hex(name.value);
      if (seen.has(`${policyId}.${assetName}`)) fail(`${what} names an asset twice`);
      seen.add(`${policyId}.${assetName}`);
      const quantity =
        amount.kind === "uint" || (signed && amount.kind === "nint")
          ? amount.value
          : fail(`${what}: a quantity is not an integer`);
      if (quantity === 0n) fail(`${what}: a quantity is zero`);
      out.push({ policyId, assetName, quantity });
    }
  }
  return out;
}

function value(item: CborItem, what: string): { lovelace: bigint; assets: Asset[] } {
  if (item.kind === "uint") return { lovelace: item.value, assets: [] };
  const [coin, multi, ...rest] = array(item, what);
  if (coin === undefined || multi === undefined || rest.length > 0)
    return fail(`${what} is not [coin, assets]`);
  return { lovelace: uint(coin, `${what}: the coin`), assets: assets(multi, what, false) };
}

function output(item: CborItem, what: string): DecodedOutput {
  // Before Babbage: [address, value, ?datum_hash].
  if (item.kind === "array") {
    const [address, amount, datumHash, ...rest] = item.items;
    if (address === undefined || amount === undefined || rest.length > 0)
      return fail(`${what} is not an output`);
    return {
      address: bytes(address, `${what}: the address`),
      ...value(amount, `${what}: the value`),
      datum:
        datumHash === undefined
          ? { kind: "none" }
          : { kind: "hash", hash: bytes(datumHash, `${what}: the datum hash`, 32) },
      hasScriptRef: false,
    };
  }
  const map = fields(item, what);
  for (const key of map.keys()) if (key > 3) fail(`${what} has an unknown field ${key}`);
  const address = map.get(0) ?? fail(`${what} has no address`);
  const amount = map.get(1) ?? fail(`${what} has no value`);
  let datum: DecodedOutput["datum"] = { kind: "none" };
  const option = map.get(2);
  if (option !== undefined) {
    const [kind, body, ...rest] = array(option, `${what}: the datum`);
    if (kind === undefined || body === undefined || rest.length > 0)
      return fail(`${what}: the datum is not [kind, data]`);
    const which = uint(kind, `${what}: the datum kind`);
    if (which === 0n) datum = { kind: "hash", hash: bytes(body, `${what}: the datum hash`, 32) };
    else if (which === 1n) {
      // An inline datum is CBOR inside a byte string, marked with tag 24.
      if (body.kind !== "tag" || body.tag !== ENCODED_CBOR_TAG)
        return fail(`${what}: the inline datum is not tagged 24`);
      datum = { kind: "inline", cbor: bytes(body.item, `${what}: the inline datum`) };
    } else fail(`${what}: an unknown datum kind`);
  }
  return {
    address: bytes(address, `${what}: the address`),
    ...value(amount, `${what}: the value`),
    datum,
    hasScriptRef: map.has(3),
  };
}

function redeemers(item: CborItem, input: Uint8Array): DecodedRedeemer[] {
  const one = (tag: CborItem, index: CborItem, data: CborItem): DecodedRedeemer => {
    const purpose = PURPOSES[small(tag, "a redeemer tag")] ?? fail("an unknown redeemer tag");
    return {
      purpose,
      index: small(index, "a redeemer index"),
      dataCbor: hex(input.subarray(data.start, data.end)),
    };
  };
  // Conway: { [tag, index] => [data, ex_units] }.
  if (item.kind === "map")
    return item.entries.map(([key, entry]) => {
      const [tag, index, ...moreKey] = array(key, "a redeemer key");
      const [data, units, ...moreEntry] = array(entry, "a redeemer");
      if (tag === undefined || index === undefined || data === undefined || units === undefined)
        return fail("a redeemer is incomplete");
      if (moreKey.length > 0 || moreEntry.length > 0) return fail("a redeemer has extra items");
      return one(tag, index, data);
    });
  // Before Conway: [[tag, index, data, ex_units], …].
  return array(item, "the redeemers").map((entry) => {
    const [tag, index, data, units, ...rest] = array(entry, "a redeemer");
    if (
      tag === undefined ||
      index === undefined ||
      data === undefined ||
      units === undefined ||
      rest.length > 0
    )
      return fail("a redeemer is not [tag, index, data, ex_units]");
    return one(tag, index, data);
  });
}

/** Body fields this reader reads. Any other key is reported in `unknownBodyFields`. */
const KNOWN_BODY_FIELDS = new Set([0, 1, 2, 3, 4, 5, 7, 8, 9, 11, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);

/** How many entries a field has; 0 only when the field is absent, so that an empty one still counts as present. */
function count(item: CborItem | undefined, what: string): number {
  if (item === undefined) return 0;
  return Math.max(1, item.kind === "map" ? item.entries.length : set(item, what).length);
}

export function decodeTransaction(txCborHex: string): DecodedTx {
  if (typeof txCborHex !== "string" || !HEX.test(txCborHex))
    throw new TxDecodeError("the transaction is not lower-case hexadecimal");
  if (txCborHex.length / 2 > MAX_TX_BYTES) throw new TxDecodeError("the transaction is too large");
  const input = Buffer.from(txCborHex, "hex");
  let root: CborItem;
  try {
    root = readCbor(input);
  } catch (error) {
    if (error instanceof CborError)
      throw new TxDecodeError(`the transaction is not valid CBOR: ${error.message}`);
    throw error;
  }

  const [bodyItem, witnessItem, validItem, auxiliaryItem, ...extra] = array(root, "the transaction");
  if (
    bodyItem === undefined ||
    witnessItem === undefined ||
    validItem === undefined ||
    auxiliaryItem === undefined ||
    extra.length > 0
  )
    return fail("the transaction is not [body, witnesses, is_valid, auxiliary_data]");
  if (validItem.kind !== "simple" || (validItem.value !== 20 && validItem.value !== 21))
    return fail("is_valid is not a boolean");
  const auxiliaryPresent = !(auxiliaryItem.kind === "simple" && auxiliaryItem.value === 22);

  const body = fields(bodyItem, "the body");
  const list = <T>(key: number, what: string, read: (item: CborItem, what: string) => T): T[] => {
    const item = body.get(key);
    return item === undefined ? [] : set(item, what).map((entry) => read(entry, what));
  };
  const optional = (key: number, what: string): bigint | null => {
    const item = body.get(key);
    return item === undefined ? null : uint(item, what);
  };

  const inputsItem = body.get(0) ?? fail("the body has no inputs");
  const outputsItem = body.get(1) ?? fail("the body has no outputs");
  const feeItem = body.get(2) ?? fail("the body has no fee");
  const mintItem = body.get(9);
  const collateralReturn = body.get(16);
  const networkItem = body.get(15);
  const scriptData = body.get(11);
  const signers = list(14, "a required signer", (item, what) => bytes(item, what, 28));
  if (new Set(signers).size !== signers.length) fail("a required signer is named twice");

  const witnesses = fields(witnessItem, "the witness set");
  for (const key of witnesses.keys()) if (key > 7) fail(`the witness set has an unknown field ${key}`);
  const redeemerItem = witnesses.get(5);

  return {
    // The hash of the body's own bytes, untouched: exactly what a key signs.
    bodyHash: hex(blake2b256(input.subarray(bodyItem.start, bodyItem.end))),
    inputs: set(inputsItem, "the inputs").map((item) => outRef(item, "an input")),
    collateralInputs: list(13, "a collateral input", outRef),
    referenceInputs: list(18, "a reference input", outRef),
    outputs: array(outputsItem, "the outputs").map((item, index) => output(item, `output ${index}`)),
    collateralReturn:
      collateralReturn === undefined ? null : output(collateralReturn, "the collateral return"),
    fee: uint(feeItem, "the fee"),
    validFromSlot: optional(8, "the validity start"),
    validToSlot: optional(3, "the time to live"),
    mint: mintItem === undefined ? [] : assets(mintItem, "the mint", true),
    requiredSigners: signers,
    networkId: networkItem === undefined ? null : small(networkItem, "the network ID"),
    withdrawals: count(body.get(5), "the withdrawals"),
    certificates: count(body.get(4), "the certificates"),
    votingProcedures: count(body.get(19), "the voting procedures"),
    proposalProcedures: count(body.get(20), "the proposal procedures"),
    auxiliaryData: auxiliaryPresent || body.has(7),
    treasury: body.has(21) || body.has(22),
    unknownBodyFields: [...body.keys()].filter((key) => !KNOWN_BODY_FIELDS.has(key)).sort((a, b) => a - b),
    scriptDataHash: scriptData === undefined ? null : bytes(scriptData, "the script data hash", 32),
    isValid: validItem.value === 21,
    redeemers: redeemerItem === undefined ? [] : redeemers(redeemerItem, input),
  };
}

/** The transaction reader custody uses. */
export const strictTxDecoder: TxDecoder = { decode: decodeTransaction };
