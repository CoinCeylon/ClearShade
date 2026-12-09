import {
  asArray,
  asBytes,
  asBytesMap,
  asNumberedMap,
  asSet,
  asSmallUint,
  asUint,
  bytesToHex,
  CborError,
  decodeCbor,
  hexToBytes,
  type Cbor,
} from "./cbor";

/*
 * Reads a Cardano transaction (Conway era) as far as the importer's checks need: what it spends,
 * what it pays to whom, its fee, how long it is valid, its collateral, and which other parts it
 * has. The parts not read here are listed by number, so a check can refuse any it does not allow.
 *
 * Only the body is read. The body is what a signature covers.
 */

export type TxInput = { txHash: string; index: number };

export type TxAsset = { policyId: string; assetName: string; quantity: bigint };

export type TxDatum = { kind: "none" } | { kind: "hash"; hash: string } | { kind: "inline"; data: Cbor };

export type TxOutput = {
  /** The address as bytes, lower-case hexadecimal. */
  address: string;
  lovelace: bigint;
  assets: TxAsset[];
  datum: TxDatum;
  /** A script stored in the output. Nothing the importer signs needs one. */
  scriptRef: boolean;
};

/** The numbers of a transaction body's parts (Conway ledger specification). */
export const BODY = {
  inputs: 0,
  outputs: 1,
  fee: 2,
  validUntil: 3,
  certificates: 4,
  withdrawals: 5,
  auxiliaryDataHash: 7,
  validFrom: 8,
  mint: 9,
  scriptDataHash: 11,
  collateral: 13,
  requiredSigners: 14,
  networkId: 15,
  collateralReturn: 16,
  totalCollateral: 17,
  referenceInputs: 18,
  votes: 19,
  proposals: 20,
  treasury: 21,
  donation: 22,
} as const;

export type TxBody = {
  /** Every part the body has, by number. */
  parts: number[];
  inputs: TxInput[];
  outputs: TxOutput[];
  fee: bigint;
  /** The first slot in which the transaction is no longer valid, if it says. */
  validUntil: bigint | undefined;
  networkId: number | undefined;
  collateral: TxInput[];
  collateralReturn: TxOutput | undefined;
  totalCollateral: bigint | undefined;
  /** Token names minted or burned, with the quantity: below zero for a burn. Empty when nothing is. */
  mint: TxAsset[];
  /** Key hashes that must sign beside the owners of the inputs. Empty when none is named. */
  requiredSigners: string[];
};

function input(item: Cbor): TxInput {
  const fields = asArray(item, "input");
  if (fields.length !== 2) throw new CborError("input: expected a transaction and an index");
  return {
    txHash: bytesToHex(asBytes(fields[0], "input transaction", 32)),
    index: asSmallUint(fields[1], "input index"),
  };
}

function assets(item: Cbor | undefined, what: string, signed: boolean): TxAsset[] {
  const found: TxAsset[] = [];
  for (const [policyId, names] of asBytesMap(item, what)) {
    if (policyId.length !== 56) throw new CborError(`${what}: a policy ID is 28 bytes`);
    for (const [assetName, quantity] of asBytesMap(names, `${what} names`)) {
      if (assetName.length > 64) throw new CborError(`${what}: a token name is at most 32 bytes`);
      if (signed && quantity.kind === "nint") found.push({ policyId, assetName, quantity: quantity.value });
      else found.push({ policyId, assetName, quantity: asUint(quantity, `${what} quantity`) });
    }
  }
  return found;
}

function value(item: Cbor | undefined): { lovelace: bigint; assets: TxAsset[] } {
  if (item?.kind === "uint") return { lovelace: item.value, assets: [] };
  const fields = asArray(item, "value");
  if (fields.length !== 2) throw new CborError("value: expected ADA and tokens");
  return { lovelace: asUint(fields[0], "ADA"), assets: assets(fields[1], "tokens", false) };
}

function datum(item: Cbor): TxDatum {
  const fields = asArray(item, "datum");
  if (fields.length !== 2) throw new CborError("datum: expected a kind and a value");
  const kind = asUint(fields[0], "datum kind");
  if (kind === 0n) return { kind: "hash", hash: bytesToHex(asBytes(fields[1], "datum hash", 32)) };
  if (kind !== 1n) throw new CborError("datum: unknown kind");
  // An inline datum is CBOR wrapped in a byte string, under tag 24.
  const wrapped = fields[1];
  if (wrapped?.kind !== "tag" || wrapped.tag !== 24n) throw new CborError("inline datum: expected tag 24");
  return { kind: "inline", data: decodeCbor(asBytes(wrapped.value, "inline datum")) };
}

function output(item: Cbor | undefined): TxOutput {
  if (item?.kind === "array") {
    // The older form: address, value, and perhaps a datum hash.
    const [address, amount, hash, ...rest] = item.items;
    if (rest.length > 0 || amount === undefined) throw new CborError("output: unknown form");
    return {
      address: bytesToHex(asBytes(address, "output address")),
      ...value(amount),
      datum:
        hash === undefined
          ? { kind: "none" }
          : { kind: "hash", hash: bytesToHex(asBytes(hash, "datum hash", 32)) },
      scriptRef: false,
    };
  }
  const fields = asNumberedMap(item, "output");
  for (const key of fields.keys()) if (key > 3) throw new CborError(`output: unknown part ${key}`);
  const inline = fields.get(2);
  return {
    address: bytesToHex(asBytes(fields.get(0), "output address")),
    ...value(fields.get(1)),
    datum: inline === undefined ? { kind: "none" } : datum(inline),
    scriptRef: fields.has(3),
  };
}

/** Reads the body of a transaction given as hexadecimal CBOR: `[body, witnesses, valid, auxiliary data]`. */
export function decodeTransaction(hex: string): TxBody {
  const transaction = asArray(decodeCbor(hexToBytes(hex)), "transaction");
  if (transaction.length !== 4) throw new CborError("transaction: expected four parts");
  const body = asNumberedMap(transaction[0], "transaction body");

  const optional = <T>(key: number, read: (item: Cbor) => T): T | undefined => {
    const item = body.get(key);
    return item === undefined ? undefined : read(item);
  };
  const inputs = (key: number, what: string) => optional(key, (item) => asSet(item, what).map(input)) ?? [];

  if (!body.has(BODY.inputs) || !body.has(BODY.outputs) || !body.has(BODY.fee))
    throw new CborError("transaction body: inputs, outputs and fee are required");

  return {
    parts: [...body.keys()],
    inputs: inputs(BODY.inputs, "inputs"),
    outputs: asArray(body.get(BODY.outputs), "outputs").map(output),
    fee: asUint(body.get(BODY.fee), "fee"),
    validUntil: optional(BODY.validUntil, (item) => asUint(item, "valid until")),
    networkId: optional(BODY.networkId, (item) => asSmallUint(item, "network")),
    collateral: inputs(BODY.collateral, "collateral"),
    collateralReturn: optional(BODY.collateralReturn, output),
    totalCollateral: optional(BODY.totalCollateral, (item) => asUint(item, "total collateral")),
    mint: optional(BODY.mint, (item) => assets(item, "mint", true)) ?? [],
    requiredSigners:
      optional(BODY.requiredSigners, (item) =>
        asSet(item, "required signers").map((key) => bytesToHex(asBytes(key, "required signer", 28))),
      ) ?? [],
  };
}
