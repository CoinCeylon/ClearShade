import type { RegistryDatum } from "../chain/registry-datum";
import type { TitleDatum, TitleStatus } from "../chain/title-datum";

import { bytesToHex, hexToBytes } from "./cbor";
import { BODY, type TxAsset, type TxInput } from "./tx";

/*
 * A CBOR writer, for the stand-in API and for tests: both need transactions to hand to the
 * importer's check. The app itself writes no transaction. The platform builds them, and the
 * browser only reads them (see `tx.ts`).
 */

type Bytes = Uint8Array;

export function join(...parts: Bytes[]): Bytes {
  const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    whole.set(part, offset);
    offset += part.length;
  }
  return whole;
}

function head(major: number, value: bigint | number): Bytes {
  const number = BigInt(value);
  const first = major << 5;
  if (number < 24n) return Uint8Array.of(first | Number(number));
  const size = number < 0x100n ? 1 : number < 0x10000n ? 2 : number < 0x100000000n ? 4 : 8;
  const bytes = new Uint8Array(1 + size);
  bytes[0] = first | (24 + Math.log2(size));
  for (let index = 0; index < size; index++)
    bytes[1 + index] = Number((number >> BigInt(8 * (size - 1 - index))) & 0xffn);
  return bytes;
}

export const cbor = {
  uint: (value: bigint | number) => head(0, value),
  /** A number below zero. */
  nint: (value: bigint | number) => head(1, -1n - BigInt(value)),
  bytes: (value: Bytes | string) => {
    const bytes = typeof value === "string" ? hexToBytes(value) : value;
    return join(head(2, bytes.length), bytes);
  },
  text: (value: string) => {
    const bytes = new TextEncoder().encode(value);
    return join(head(3, bytes.length), bytes);
  },
  array: (items: Bytes[]) => join(head(4, items.length), ...items),
  /** A list without a stated length, as Plutus data writes a constructor's fields. */
  openArray: (items: Bytes[]) => join(Uint8Array.of(0x9f), ...items, Uint8Array.of(0xff)),
  map: (entries: [Bytes, Bytes][]) => join(head(5, entries.length), ...entries.flat()),
  tag: (tag: bigint | number, item: Bytes) => join(head(6, tag), item),
  bool: (value: boolean) => Uint8Array.of(value ? 0xf5 : 0xf4),
  null: () => Uint8Array.of(0xf6),
};

/* Plutus data */

export const plutus = {
  /** Constructors 0 to 6. With fields, the list has no stated length, as the Plutus tools write it. */
  constr: (number: number, fields: Bytes[]) =>
    cbor.tag(121 + number, fields.length === 0 ? cbor.array([]) : cbor.openArray(fields)),
  int: (value: bigint | number) => (BigInt(value) < 0n ? cbor.nint(value) : cbor.uint(value)),
  bytes: (hex: string) => cbor.bytes(hex),
};

function statusData(status: TitleStatus): Bytes {
  const pledgeData = (pledge: NonNullable<Extract<TitleStatus, { kind: "Listed" }>["pledge"]>) =>
    plutus.constr(0, [
      plutus.bytes(pledge.lender),
      plutus.bytes(pledge.claimCommitment),
      plutus.bytes(pledge.reportHash),
      plutus.int(pledge.enforceableAfter),
    ]);
  if (status.kind === "Active") return plutus.constr(0, []);
  if (status.kind === "Pledged") return plutus.constr(1, [pledgeData(status.pledge)]);
  const { terms, pledge } = status;
  const settlement =
    terms.settlement.kind === "AtomicSwap"
      ? plutus.constr(0, [plutus.int(terms.settlement.price), plutus.int(terms.settlement.lenderAmount)])
      : plutus.constr(1, [
          plutus.bytes(terms.settlement.buyerBank),
          plutus.bytes(terms.settlement.termsHash),
        ]);
  return plutus.constr(2, [
    // Aiken's Option: Some is constructor 0 with the value, None is constructor 1.
    pledge ? plutus.constr(0, [pledgeData(pledge)]) : plutus.constr(1, []),
    plutus.constr(0, [plutus.bytes(terms.buyer), plutus.int(terms.expiresAt), settlement]),
  ]);
}

/** The title datum as Plutus data (DESIGN §5.4): the opposite of `decodeTitleDatum`. */
export function encodeTitleDatum(datum: TitleDatum): Bytes {
  return plutus.constr(0, [
    plutus.int(datum.version),
    plutus.bytes(datum.carrier),
    plutus.bytes(datum.blCommitment),
    plutus.bytes(datum.docCommitment),
    plutus.bytes(datum.holder),
    statusData(datum.status),
  ]);
}

/** The registry datum as Plutus data (DESIGN §5.2): the opposite of `decodeRegistryDatum`. */
export function encodeRegistryDatum(datum: RegistryDatum): Bytes {
  const keys = (hashes: string[]) =>
    hashes.length === 0 ? cbor.array([]) : cbor.openArray(hashes.map(plutus.bytes));
  return plutus.constr(0, [
    plutus.int(datum.version),
    cbor.map(datum.carriers.map((carrier) => [plutus.bytes(carrier.key), plutus.bytes(carrier.codeHex)])),
    keys(datum.banks),
    keys(datum.admins),
    plutus.int(datum.threshold),
  ]);
}

/* Transactions */

export type OutputToWrite = {
  /** The address as bytes, in hexadecimal. */
  address: string;
  lovelace: bigint;
  assets?: TxAsset[];
  /** Plutus data, already written. */
  inlineDatum?: Bytes;
  /** Only the hash of a datum, when no inline datum is given: for tests of what a check refuses. */
  datumHash?: string;
  scriptRef?: boolean;
};

export type BodyToWrite = {
  inputs: TxInput[];
  outputs: OutputToWrite[];
  fee: bigint;
  validUntil?: bigint;
  networkId?: number;
  collateral?: TxInput[];
  collateralReturn?: OutputToWrite;
  totalCollateral?: bigint;
  requiredSigners?: string[];
  referenceInputs?: TxInput[];
  scriptDataHash?: string;
  /** Minted (above zero) or burned (below zero). */
  mint?: TxAsset[];
  /** Any other part, by its number: for tests of what a check refuses. */
  more?: [number, Bytes][];
};

const inputBytes = ({ txHash, index }: TxInput) => cbor.array([cbor.bytes(txHash), cbor.uint(index)]);
const set = (items: Bytes[]) => cbor.tag(258, cbor.array(items));

function assetsBytes(assets: TxAsset[]): Bytes {
  const byPolicy = new Map<string, TxAsset[]>();
  for (const asset of assets) byPolicy.set(asset.policyId, [...(byPolicy.get(asset.policyId) ?? []), asset]);
  return cbor.map(
    [...byPolicy].map(([policyId, held]) => [
      cbor.bytes(policyId),
      cbor.map(held.map((asset) => [cbor.bytes(asset.assetName), plutus.int(asset.quantity)])),
    ]),
  );
}

export function outputBytes(output: OutputToWrite): Bytes {
  const entries: [Bytes, Bytes][] = [
    [cbor.uint(0), cbor.bytes(output.address)],
    [
      cbor.uint(1),
      output.assets?.length
        ? cbor.array([cbor.uint(output.lovelace), assetsBytes(output.assets)])
        : cbor.uint(output.lovelace),
    ],
  ];
  if (output.inlineDatum)
    entries.push([cbor.uint(2), cbor.array([cbor.uint(1), cbor.tag(24, cbor.bytes(output.inlineDatum))])]);
  else if (output.datumHash)
    entries.push([cbor.uint(2), cbor.array([cbor.uint(0), cbor.bytes(output.datumHash)])]);
  // A one-byte "script" of language 3, for tests: the check refuses any stored script.
  if (output.scriptRef)
    entries.push([cbor.uint(3), cbor.tag(24, cbor.bytes(cbor.array([cbor.uint(3), cbor.bytes("00")])))]);
  return cbor.map(entries);
}

/** An unsigned transaction in hexadecimal: the body, no witnesses, valid, no auxiliary data. */
export function encodeTransaction(body: BodyToWrite): string {
  const parts: [number, Bytes][] = [
    [BODY.inputs, set(body.inputs.map(inputBytes))],
    [BODY.outputs, cbor.array(body.outputs.map(outputBytes))],
    [BODY.fee, cbor.uint(body.fee)],
  ];
  const add = (key: number, bytes: Bytes | undefined) => {
    if (bytes) parts.push([key, bytes]);
  };
  add(BODY.validUntil, body.validUntil === undefined ? undefined : cbor.uint(body.validUntil));
  add(BODY.mint, body.mint && assetsBytes(body.mint));
  add(BODY.scriptDataHash, body.scriptDataHash === undefined ? undefined : cbor.bytes(body.scriptDataHash));
  add(BODY.collateral, body.collateral && set(body.collateral.map(inputBytes)));
  add(BODY.requiredSigners, body.requiredSigners && set(body.requiredSigners.map((key) => cbor.bytes(key))));
  add(BODY.networkId, body.networkId === undefined ? undefined : cbor.uint(body.networkId));
  add(BODY.collateralReturn, body.collateralReturn && outputBytes(body.collateralReturn));
  add(BODY.totalCollateral, body.totalCollateral === undefined ? undefined : cbor.uint(body.totalCollateral));
  add(BODY.referenceInputs, body.referenceInputs && set(body.referenceInputs.map(inputBytes)));
  parts.push(...(body.more ?? []));
  parts.sort(([a], [b]) => a - b);

  return bytesToHex(
    cbor.array([
      cbor.map(parts.map(([key, bytes]) => [cbor.uint(key), bytes])),
      cbor.map([]),
      cbor.bool(true),
      cbor.null(),
    ]),
  );
}
