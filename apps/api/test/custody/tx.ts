/*
 * Transactions for the custody tests, built byte by byte. Writing the CBOR by hand means a test
 * can make exactly the transaction it wants, including ones no builder would make: a field twice,
 * an unknown field, an output with a mainnet address.
 *
 * Every hash and key here is a made-up constant (the same byte repeated). Nothing is on a chain.
 */
import { posixMsToSlot, PREPROD_SLOT_CONFIG, type TitleDatum } from "@clearshade/cardano/codecs";

import {
  realDatumCodec,
  type Asset,
  type ChainOutput,
  type ChainReader,
  type OutRef,
} from "../../src/custody/ports.js";
import type { Expected } from "../../src/custody/policy.js";

// --- CBOR, as hexadecimal ---------------------------------------------------------------------

function head(major: number, argument: bigint): string {
  const type = major << 5;
  const byte = (value: number) => value.toString(16).padStart(2, "0");
  if (argument < 24n) return byte(type | Number(argument));
  if (argument < 1n << 8n) return byte(type | 24) + argument.toString(16).padStart(2, "0");
  if (argument < 1n << 16n) return byte(type | 25) + argument.toString(16).padStart(4, "0");
  if (argument < 1n << 32n) return byte(type | 26) + argument.toString(16).padStart(8, "0");
  return byte(type | 27) + argument.toString(16).padStart(16, "0");
}

export const cbor = {
  uint: (value: bigint | number) => head(0, BigInt(value)),
  int: (value: bigint) => (value >= 0n ? head(0, value) : head(1, -1n - value)),
  bytes: (hex: string) => head(2, BigInt(hex.length / 2)) + hex,
  array: (items: string[]) => head(4, BigInt(items.length)) + items.join(""),
  /** Entries are written in the order given, so a test can repeat a key. */
  map: (entries: [string, string][]) =>
    head(5, BigInt(entries.length)) + entries.map(([k, v]) => k + v).join(""),
  tag: (tag: number, item: string) => head(6, BigInt(tag)) + item,
  true: "f5",
  false: "f4",
  null: "f6",
};

// --- Made-up constants ------------------------------------------------------------------------

export const TITLE_POLICY = "a1".repeat(28);
export const OTHER_POLICY = "a2".repeat(28);
export const TITLE_ID = "c1".repeat(32);
/** The title script's enterprise address on a test network: header 0x70 and the script hash. */
export const TITLE_ADDRESS = `70${TITLE_POLICY}`;
export const SPONSOR_KEY_HASH = "5f".repeat(28);
/** An enterprise key address on a test network: header 0x60 and the key hash. */
export const SPONSOR_ADDRESS = `60${SPONSOR_KEY_HASH}`;
export const STRANGER_ADDRESS = `60${"99".repeat(28)}`;

export const CARRIER = "ca".repeat(28);
export const HOLDER = "0e".repeat(28);
export const NEW_HOLDER = "0f".repeat(28);
export const LENDER = "1e".repeat(28);

export const TITLE_REF: OutRef = { txHash: "d1".repeat(32), outputIndex: 0 };
export const SPONSOR_REF: OutRef = { txHash: "e1".repeat(32), outputIndex: 1 };
export const COLLATERAL_REF: OutRef = { txHash: "e2".repeat(32), outputIndex: 0 };

/** The moment the tests take as now, and its slot on Preprod. */
export const NOW = new Date("2026-12-10T08:00:00.000Z");
export const slotAt = (ms: number): bigint => BigInt(posixMsToSlot(BigInt(ms), PREPROD_SLOT_CONFIG));

export const keyAddress = (keyHash: string): string => `60${keyHash}`;

export const activeDatum = (holder = HOLDER): TitleDatum => ({
  version: 1n,
  carrier: CARRIER,
  blCommitment: "b1".repeat(32),
  docCommitment: "d0".repeat(32),
  holder,
  status: { kind: "Active" },
});

// --- A transaction ----------------------------------------------------------------------------

export type OutputSpec = {
  address: string;
  lovelace: bigint;
  assets?: Asset[];
  inlineDatum?: string;
  datumHash?: string;
  scriptRef?: boolean;
  /** Written in the older array form. */
  legacy?: boolean;
};

export type TxParts = {
  inputs: OutRef[];
  outputs: OutputSpec[];
  fee?: bigint;
  /** `invalid_hereafter`. Null leaves it out. */
  ttl?: bigint | null;
  validFrom?: bigint;
  mint?: Asset[];
  requiredSigners?: string[];
  collateral?: OutRef[];
  collateralReturn?: OutputSpec;
  referenceInputs?: OutRef[];
  networkId?: number;
  redeemers?: { purpose: number; index: number; data: string }[];
  /** Body entries written as they are, after the others: `[key, CBOR]`. */
  extraBody?: [number, string][];
  isValid?: boolean;
  /** The auxiliary data element; null by default. */
  auxiliary?: string;
  /** Witness-set entries written as they are: `[key, CBOR]`. */
  extraWitnesses?: [number, string][];
};

const outRef = (ref: OutRef) => cbor.array([cbor.bytes(ref.txHash), cbor.uint(ref.outputIndex)]);

function multiAsset(assets: Asset[]): string {
  const policies = [...new Set(assets.map((asset) => asset.policyId))];
  return cbor.map(
    policies.map((policy) => [
      cbor.bytes(policy),
      cbor.map(
        assets
          .filter((a) => a.policyId === policy)
          .map((a) => [cbor.bytes(a.assetName), cbor.int(a.quantity)]),
      ),
    ]),
  );
}

function value(spec: OutputSpec): string {
  return spec.assets === undefined || spec.assets.length === 0
    ? cbor.uint(spec.lovelace)
    : cbor.array([cbor.uint(spec.lovelace), multiAsset(spec.assets)]);
}

export function output(spec: OutputSpec): string {
  if (spec.legacy === true)
    return cbor.array([
      cbor.bytes(spec.address),
      value(spec),
      ...(spec.datumHash === undefined ? [] : [cbor.bytes(spec.datumHash)]),
    ]);
  const entries: [string, string][] = [
    [cbor.uint(0), cbor.bytes(spec.address)],
    [cbor.uint(1), value(spec)],
  ];
  if (spec.inlineDatum !== undefined)
    entries.push([cbor.uint(2), cbor.array([cbor.uint(1), cbor.tag(24, cbor.bytes(spec.inlineDatum))])]);
  else if (spec.datumHash !== undefined)
    entries.push([cbor.uint(2), cbor.array([cbor.uint(0), cbor.bytes(spec.datumHash)])]);
  if (spec.scriptRef === true) entries.push([cbor.uint(3), cbor.tag(24, cbor.bytes("00"))]);
  return cbor.map(entries);
}

export function txBody(parts: TxParts): string {
  const entries: [string, string][] = [
    [cbor.uint(0), cbor.tag(258, cbor.array(parts.inputs.map(outRef)))],
    [cbor.uint(1), cbor.array(parts.outputs.map(output))],
    [cbor.uint(2), cbor.uint(parts.fee ?? 200_000n)],
  ];
  if (parts.ttl !== null)
    entries.push([cbor.uint(3), cbor.uint(parts.ttl ?? slotAt(NOW.getTime() + 5 * 60_000))]);
  if (parts.validFrom !== undefined) entries.push([cbor.uint(8), cbor.uint(parts.validFrom)]);
  if (parts.mint !== undefined && parts.mint.length > 0) entries.push([cbor.uint(9), multiAsset(parts.mint)]);
  if (parts.redeemers !== undefined && parts.redeemers.length > 0)
    entries.push([cbor.uint(11), cbor.bytes("5d".repeat(32))]);
  if (parts.collateral !== undefined)
    entries.push([cbor.uint(13), cbor.tag(258, cbor.array(parts.collateral.map(outRef)))]);
  if (parts.requiredSigners !== undefined)
    entries.push([cbor.uint(14), cbor.tag(258, cbor.array(parts.requiredSigners.map(cbor.bytes)))]);
  if (parts.networkId !== undefined) entries.push([cbor.uint(15), cbor.uint(parts.networkId)]);
  if (parts.collateralReturn !== undefined) entries.push([cbor.uint(16), output(parts.collateralReturn)]);
  if (parts.referenceInputs !== undefined)
    entries.push([cbor.uint(18), cbor.tag(258, cbor.array(parts.referenceInputs.map(outRef)))]);
  for (const [key, item] of parts.extraBody ?? []) entries.push([cbor.uint(key), item]);
  return cbor.map(entries);
}

/** The whole transaction: `[body, witness_set, is_valid, auxiliary_data]`, in hexadecimal. */
export function buildTx(parts: TxParts): string {
  const witnesses: [string, string][] = [];
  if (parts.redeemers !== undefined && parts.redeemers.length > 0)
    witnesses.push([
      cbor.uint(5),
      cbor.map(
        parts.redeemers.map((redeemer) => [
          cbor.array([cbor.uint(redeemer.purpose), cbor.uint(redeemer.index)]),
          cbor.array([redeemer.data, cbor.array([cbor.uint(1_000_000), cbor.uint(500_000_000)])]),
        ]),
      ),
    ]);
  for (const [key, item] of parts.extraWitnesses ?? []) witnesses.push([cbor.uint(key), item]);
  return cbor.array([
    txBody(parts),
    cbor.map(witnesses),
    parts.isValid === false ? cbor.false : cbor.true,
    parts.auxiliary ?? cbor.null,
  ]);
}

// --- The chain, as a test sees it ---------------------------------------------------------------

export type FakeChain = ChainReader & {
  outputs: Map<string, ChainOutput>;
  titles: Map<string, ChainOutput & { ref: OutRef }>;
  put(ref: OutRef, output: ChainOutput): void;
  putTitle(titleId: string, ref: OutRef, datum: TitleDatum, lovelace?: bigint): void;
};

const key = (ref: OutRef) => `${ref.txHash}#${ref.outputIndex}`;

export const TITLE_LOVELACE = 2_000_000n;

/** A chain that holds what a test puts on it, and nothing else. */
export function fakeChain(): FakeChain {
  const chain: FakeChain = {
    outputs: new Map(),
    titles: new Map(),
    put: (ref, value) => void chain.outputs.set(key(ref), value),
    putTitle: (titleId, ref, datum, lovelace = TITLE_LOVELACE) => {
      const held: ChainOutput = {
        address: TITLE_ADDRESS,
        lovelace,
        assets: [{ policyId: TITLE_POLICY, assetName: titleId, quantity: 1n }],
        inlineDatum: realDatumCodec.encodeTitleDatum(datum),
      };
      chain.outputs.set(key(ref), held);
      chain.titles.set(titleId, { ...held, ref });
    },
    output: (ref) => Promise.resolve(chain.outputs.get(key(ref)) ?? null),
    titleUtxo: (titleId) => Promise.resolve(chain.titles.get(titleId) ?? null),
  };
  chain.put(SPONSOR_REF, { address: SPONSOR_ADDRESS, lovelace: 50_000_000n, assets: [], inlineDatum: null });
  chain.put(COLLATERAL_REF, {
    address: SPONSOR_ADDRESS,
    lovelace: 5_000_000n,
    assets: [],
    inlineDatum: null,
  });
  return chain;
}

// --- A transfer: the plain case most tests start from -------------------------------------------

export const titleToken: Asset = { policyId: TITLE_POLICY, assetName: TITLE_ID, quantity: 1n };

/** What a transfer of the test title to NEW_HOLDER must look like. */
export function transferExpected(): Expected {
  return {
    spends: [TITLE_REF],
    titleOutput: {
      address: TITLE_ADDRESS,
      policyId: TITLE_POLICY,
      assetName: TITLE_ID,
      minLovelace: TITLE_LOVELACE.toString(),
      datumCbor: realDatumCodec.encodeTitleDatum(activeDatum(NEW_HOLDER)),
    },
    mint: [],
    maxValidToMs: String(NOW.getTime() + 15 * 60_000),
    requiredSigners: [HOLDER],
    redeemers: {
      spend: realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER }),
      mint: null,
    },
  };
}

/** A transfer transaction that matches `transferExpected()`. Tests change one thing at a time. */
export function transferParts(): TxParts {
  return {
    // The ledger sorts inputs: the title's (d1…) comes before the sponsor's (e1…), so its redeemer index is 0.
    inputs: [TITLE_REF, SPONSOR_REF],
    outputs: [
      {
        address: TITLE_ADDRESS,
        lovelace: TITLE_LOVELACE,
        assets: [titleToken],
        inlineDatum: realDatumCodec.encodeTitleDatum(activeDatum(NEW_HOLDER)),
      },
      { address: SPONSOR_ADDRESS, lovelace: 49_800_000n },
    ],
    requiredSigners: [HOLDER],
    collateral: [COLLATERAL_REF],
    redeemers: [
      {
        purpose: 0,
        index: 0,
        data: realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER }),
      },
    ],
  };
}

// --- bech32, for the one place custody takes an address as text ---------------------------------

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: number[]): number {
  const generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) check ^= generator[bit] ?? 0;
  }
  return check;
}

/** The bech32 text of address bytes, with the given prefix (`addr_test` or, for a refusal test, `addr`). */
export function toBech32(hex: string, prefix = "addr_test"): string {
  const words: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const byte of Buffer.from(hex, "hex")) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((buffer << (5 - bits)) & 31);
  const expanded = [...prefix].map((c) => c.charCodeAt(0) >>> 5);
  expanded.push(0, ...[...prefix].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((index) => (mod >>> (5 * (5 - index))) & 31);
  return `${prefix}1${[...words, ...checksum].map((word) => CHARSET[word]).join("")}`;
}
