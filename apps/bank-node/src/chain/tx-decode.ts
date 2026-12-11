/*
 * Decodes an unsigned Cardano transaction (Conway era) into plain values the signing policy can
 * check (#31, step 8). The platform builds the transaction and is not trusted (T12), so this is
 * strict by design:
 *
 *   - a body field this file does not know is an error, never skipped: a field the policy
 *     cannot see is a field it cannot refuse;
 *   - a duplicate key in the body is an error (ledgers and tools may disagree on which wins);
 *   - the transaction ID is the hash of the body's bytes exactly as they were sent.
 *
 * Field numbers are the ledger's (conway.cddl, transaction_body).
 */
import { blake2b256, hex } from "@clearshade/shared";

import { CborError, decodeCbor, rawBytes, type CborItem } from "./cbor.js";

export class TxDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TxDecodeError";
  }
}

export type OutRef = { txHash: string; outputIndex: number };

export type TxOutput = {
  /** The address bytes, in hexadecimal. The first byte holds the kind and the network. */
  address: string;
  lovelace: bigint;
  /** Native assets: policy ID then asset name, in hexadecimal, to quantity. */
  assets: Map<string, bigint>;
  /** The inline datum's bytes, in hexadecimal, exactly as they were sent. */
  inlineDatum: string | undefined;
  /** True when the output carries a datum hash and no inline datum. */
  hasDatumHash: boolean;
  hasScriptRef: boolean;
};

export type TxRedeemer = {
  /** 0 spend, 1 mint, 2 certificate, 3 reward, 4 vote, 5 proposal. */
  tag: number;
  index: number;
  /** The redeemer's data bytes, in hexadecimal, exactly as they were sent. */
  data: string;
};

export type DecodedTx = {
  /** blake2b-256 of the body's bytes. */
  txHash: string;
  /** In the ledger's order: sorted by transaction ID, then index. Redeemer indexes count in it. */
  inputs: OutRef[];
  outputs: TxOutput[];
  fee: bigint;
  /** The last slot the transaction is valid in is the one before this. Absent: valid for ever. */
  ttl: number | undefined;
  validityStart: number | undefined;
  certificates: number;
  withdrawals: number;
  /** Policy ID and asset name to quantity, for every minted or burnt asset. */
  mint: Map<string, bigint>;
  /** The body has a mint field at all, even an empty one. */
  mintPresent: boolean;
  collateral: OutRef[];
  collateralReturn: TxOutput | undefined;
  totalCollateral: bigint | undefined;
  requiredSigners: string[];
  referenceInputs: OutRef[];
  networkId: number | undefined;
  /** Votes, proposals, a treasury value or a donation are present. */
  governance: boolean;
  hasAuxiliaryData: boolean;
  redeemers: TxRedeemer[];
  /** Key witnesses already in the transaction. */
  vkeyWitnesses: number;
};

const fail = (message: string): never => {
  throw new TxDecodeError(message);
};

const uint = (item: CborItem, what: string): bigint =>
  item.type === "uint" ? item.value : fail(`${what} is not an unsigned integer`);

function small(item: CborItem, what: string): number {
  const value = uint(item, what);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`${what} is out of range`);
  return Number(value);
}

const bytesOf = (item: CborItem, what: string, size?: number): Uint8Array => {
  if (item.type !== "bytes") return fail(`${what} is not a byte string`);
  if (size !== undefined && item.value.length !== size) fail(`${what} is not ${size} bytes`);
  return item.value;
};

/** A list, or a set written with tag 258 as Conway tools do. */
function list(item: CborItem, what: string): CborItem[] {
  if (item.type === "tag" && item.tag === 258n) return list(item.item, what);
  return item.type === "array" ? item.items : fail(`${what} is not a list`);
}

/** A map with unsigned-integer keys, each at most once. */
function fields(item: CborItem, what: string): Map<number, CborItem> {
  if (item.type !== "map") return fail(`${what} is not a map`);
  const found = new Map<number, CborItem>();
  for (const [key, value] of item.entries) {
    const number = small(key, `a key of ${what}`);
    if (found.has(number)) fail(`${what} has key ${number} twice`);
    found.set(number, value);
  }
  return found;
}

function outRef(item: CborItem): OutRef {
  if (item.type !== "array" || item.items.length !== 2)
    return fail("an input is not [transaction ID, index]");
  const [id, index] = item.items as [CborItem, CborItem];
  return {
    txHash: hex(bytesOf(id, "an input's transaction ID", 32)),
    outputIndex: small(index, "an input's index"),
  };
}

function outRefs(item: CborItem | undefined, what: string): OutRef[] {
  if (item === undefined) return [];
  const refs = list(item, what).map(outRef);
  const seen = new Set(refs.map((ref) => `${ref.txHash}#${ref.outputIndex}`));
  if (seen.size !== refs.length) fail(`${what} names an output twice`);
  return refs;
}

/** Policy ID and asset name to quantity. `signed` allows negative quantities (a mint field). */
function multiasset(item: CborItem, what: string, signed: boolean): Map<string, bigint> {
  if (item.type !== "map") return fail(`${what} is not a map of policies`);
  const assets = new Map<string, bigint>();
  for (const [policy, names] of item.entries) {
    const policyId = hex(bytesOf(policy, `a policy ID in ${what}`, 28));
    if (names.type !== "map") return fail(`${what} has a policy without a map of assets`);
    for (const [name, quantity] of names.entries) {
      const assetName = bytesOf(name, `an asset name in ${what}`);
      if (assetName.length > 32) fail(`an asset name in ${what} is longer than 32 bytes`);
      const unit = policyId + hex(assetName);
      if (assets.has(unit)) fail(`${what} names an asset twice`);
      const amount =
        quantity.type === "uint" || (signed && quantity.type === "nint")
          ? quantity.value
          : fail(`a quantity in ${what} is not an integer`);
      // The ledger takes no zero quantity; a reader that let one pass could count it as a token.
      if (amount === 0n) fail(`a quantity in ${what} is zero`);
      assets.set(unit, amount);
    }
  }
  return assets;
}

function value(item: CborItem, what: string): { lovelace: bigint; assets: Map<string, bigint> } {
  if (item.type === "uint") return { lovelace: item.value, assets: new Map() };
  if (item.type !== "array" || item.items.length !== 2) return fail(`${what} is not an amount`);
  const [coin, assets] = item.items as [CborItem, CborItem];
  return { lovelace: uint(coin, `${what}'s lovelace`), assets: multiasset(assets, what, false) };
}

function output(item: CborItem): TxOutput {
  // The pre-Babbage form: [address, amount, ?datum hash].
  if (item.type === "array") {
    if (item.items.length < 2 || item.items.length > 3)
      return fail("an output has the wrong number of parts");
    const [address, amount, datumHash] = item.items as [CborItem, CborItem, CborItem | undefined];
    if (datumHash !== undefined) bytesOf(datumHash, "an output's datum hash", 32);
    return {
      address: hex(bytesOf(address, "an output's address")),
      ...value(amount, "an output's amount"),
      inlineDatum: undefined,
      hasDatumHash: item.items.length === 3,
      hasScriptRef: false,
    };
  }
  const parts = fields(item, "an output");
  for (const key of parts.keys()) if (key > 3) fail(`an output has an unknown field ${key}`);
  const address = parts.get(0);
  const amount = parts.get(1);
  if (address === undefined || amount === undefined) return fail("an output has no address or no amount");

  let inlineDatum: string | undefined;
  let hasDatumHash = false;
  const datum = parts.get(2);
  if (datum !== undefined) {
    if (datum.type !== "array" || datum.items.length !== 2)
      return fail("an output's datum is not [kind, datum]");
    const [kind, content] = datum.items as [CborItem, CborItem];
    const which = small(kind, "an output's datum kind");
    if (which === 0) {
      bytesOf(content, "an output's datum hash", 32);
      hasDatumHash = true;
    } else if (which === 1) {
      // #6.24(bytes .cbor plutus_data): the datum is the content of the wrapped byte string.
      if (content.type !== "tag" || content.tag !== 24n)
        return fail("an inline datum is not wrapped in tag 24");
      inlineDatum = hex(bytesOf(content.item, "an inline datum"));
    } else {
      return fail("an output's datum kind is neither a hash nor inline");
    }
  }
  return {
    address: hex(bytesOf(address, "an output's address")),
    ...value(amount, "an output's amount"),
    inlineDatum,
    hasDatumHash,
    hasScriptRef: parts.has(3),
  };
}

function redeemers(bytes: Uint8Array, item: CborItem | undefined): TxRedeemer[] {
  if (item === undefined) return [];
  const found: TxRedeemer[] = [];
  const add = (tag: CborItem, index: CborItem, data: CborItem) => {
    const which = small(tag, "a redeemer's tag");
    if (which > 5) fail("a redeemer's tag is unknown");
    found.push({ tag: which, index: small(index, "a redeemer's index"), data: hex(rawBytes(bytes, data)) });
  };
  if (item.type === "map") {
    // Conway: { [tag, index] => [data, ex_units] }
    for (const [key, entry] of item.entries) {
      if (
        key.type !== "array" ||
        key.items.length !== 2 ||
        entry.type !== "array" ||
        entry.items.length !== 2
      )
        return fail("a redeemer is not [tag, index] => [data, units]");
      add(key.items[0] as CborItem, key.items[1] as CborItem, entry.items[0] as CborItem);
    }
  } else {
    // Before Conway: [[tag, index, data, ex_units], ...]
    for (const entry of list(item, "the redeemers")) {
      if (entry.type !== "array" || entry.items.length !== 4)
        return fail("a redeemer is not [tag, index, data, units]");
      add(entry.items[0] as CborItem, entry.items[1] as CborItem, entry.items[2] as CborItem);
    }
  }
  const keys = new Set(found.map((redeemer) => `${redeemer.tag}:${redeemer.index}`));
  if (keys.size !== found.length) fail("two redeemers have the same purpose");
  return found;
}

/** Every body field the ledger defines in the Conway era. Anything else is refused. */
const BODY_FIELDS = new Set([0, 1, 2, 3, 4, 5, 7, 8, 9, 11, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);

/** Larger than any transaction the ledger takes (16 KiB on Preprod), with room to spare. */
export const MAX_TX_BYTES = 65_536;

/** How many entries a field has. An empty field that is present still counts as one. */
const presentCount = (entries: number): number => Math.max(1, entries);

/** Decodes a transaction given as CBOR in hexadecimal. Throws `TxDecodeError`. */
export function decodeTx(cborHex: string): DecodedTx {
  if (typeof cborHex !== "string" || !/^(?:[0-9a-f]{2})+$/.test(cborHex))
    return fail("the transaction is not lower-case hexadecimal");
  if (cborHex.length / 2 > MAX_TX_BYTES) return fail("the transaction is too large");
  const bytes = Uint8Array.from(Buffer.from(cborHex, "hex"));
  let root: CborItem;
  try {
    root = decodeCbor(bytes);
  } catch (error) {
    return fail(error instanceof CborError ? error.message : "the transaction is not CBOR");
  }
  if (root.type !== "array" || root.items.length !== 4)
    return fail("a transaction is [body, witnesses, validity flag, auxiliary data]");
  const [bodyItem, witnessItem, valid, auxiliary] = root.items as [CborItem, CborItem, CborItem, CborItem];
  if (valid.type !== "simple" || valid.value !== true)
    fail("the transaction is marked as failing its scripts");

  const body = fields(bodyItem, "the body");
  for (const key of body.keys()) if (!BODY_FIELDS.has(key)) fail(`the body has an unknown field ${key}`);

  const inputs = outRefs(body.get(0), "the inputs");
  if (inputs.length === 0) fail("the transaction has no inputs");
  inputs.sort((a, b) =>
    a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
  );

  const outputsItem = body.get(1);
  const feeItem = body.get(2);
  if (outputsItem === undefined || feeItem === undefined) return fail("the body has no outputs or no fee");

  const ttl = body.get(3);
  const start = body.get(8);
  const mint = body.get(9);
  const withdrawals = body.get(5);
  const certificates = body.get(4);
  const collateralReturn = body.get(16);
  const totalCollateral = body.get(17);
  const network = body.get(15);
  const signers = body.get(14);

  const requiredSigners =
    signers === undefined
      ? []
      : list(signers, "the required signers").map((item) => hex(bytesOf(item, "a required signer", 28)));
  if (new Set(requiredSigners).size !== requiredSigners.length) fail("a required signer is named twice");

  const witnesses = fields(witnessItem, "the witness set");
  for (const key of witnesses.keys()) if (key > 7) fail(`the witness set has an unknown field ${key}`);
  const vkeys = witnesses.get(0);

  return {
    txHash: hex(blake2b256(rawBytes(bytes, bodyItem))),
    inputs,
    outputs: list(outputsItem, "the outputs").map(output),
    fee: uint(feeItem, "the fee"),
    ttl: ttl === undefined ? undefined : small(ttl, "the upper bound"),
    validityStart: start === undefined ? undefined : small(start, "the lower bound"),
    certificates:
      certificates === undefined ? 0 : presentCount(list(certificates, "the certificates").length),
    withdrawals:
      withdrawals === undefined
        ? 0
        : withdrawals.type === "map"
          ? presentCount(withdrawals.entries.length)
          : fail("the withdrawals are not a map"),
    mint: mint === undefined ? new Map<string, bigint>() : multiasset(mint, "the mint", true),
    mintPresent: mint !== undefined,
    collateral: outRefs(body.get(13), "the collateral"),
    collateralReturn: collateralReturn === undefined ? undefined : output(collateralReturn),
    totalCollateral:
      totalCollateral === undefined ? undefined : uint(totalCollateral, "the total collateral"),
    requiredSigners,
    referenceInputs: outRefs(body.get(18), "the reference inputs"),
    networkId: network === undefined ? undefined : small(network, "the network ID"),
    governance: body.has(19) || body.has(20) || body.has(21) || body.has(22),
    hasAuxiliaryData: body.has(7) || !(auxiliary.type === "simple" && auxiliary.value === null),
    redeemers: redeemers(bytes, witnesses.get(5)),
    vkeyWitnesses: vkeys === undefined ? 0 : list(vkeys, "the key witnesses").length,
  };
}
