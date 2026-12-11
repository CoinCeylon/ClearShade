/*
 * A Pledge transaction for tests, written out field by field in the ledger's own layout
 * (conway.cddl), so that a test can change any one field and see what the signing policy says.
 *
 * The transaction builders of #25 are not in this tree yet. Until they are, this encoder stands
 * in for them: it produces the bytes a builder would, and nothing here is ever submitted.
 * Every key and hash below is a fixed, obvious byte pattern. TEST VALUES ONLY.
 */
import {
  encodeTitleAction,
  posixMsToSlot,
  PREPROD_SLOT_CONFIG,
  toCbor,
  type Pledge,
  type TitleDatum,
} from "@clearshade/cardano/codecs";

import { refKey, type ChainUtxo, type TitleUtxo } from "../src/chain/reader.js";
import type { OutRef } from "../src/chain/tx-decode.js";
import { expectedPledgedDatum, type PledgeExpectation } from "../src/policy/signing-policy.js";

/* ---------------------------------------------------------------------------------------------- */
/* A CBOR writer, for tests                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export type Cbor =
  | bigint
  | number
  | string
  | boolean
  | null
  | Uint8Array
  | Cbor[]
  | Map<Cbor, Cbor>
  | { tag: number; value: Cbor }
  | { raw: string };

function head(major: number, value: bigint): Uint8Array {
  const m = major << 5;
  if (value < 24n) return Uint8Array.of(m | Number(value));
  if (value < 0x100n) return Uint8Array.of(m | 24, Number(value));
  if (value < 0x10000n) return Uint8Array.of(m | 25, Number(value >> 8n), Number(value & 0xffn));
  if (value < 0x100000000n) {
    const out = new Uint8Array(5);
    out[0] = m | 26;
    new DataView(out.buffer).setUint32(1, Number(value));
    return out;
  }
  const out = new Uint8Array(9);
  out[0] = m | 27;
  new DataView(out.buffer).setBigUint64(1, value);
  return out;
}

const join = (parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts));

export function encode(value: Cbor): Uint8Array {
  if (typeof value === "number") return encode(BigInt(value));
  if (typeof value === "bigint") return value >= 0n ? head(0, value) : head(1, -1n - value);
  if (typeof value === "string") {
    const text = Buffer.from(value, "utf8");
    return join([head(3, BigInt(text.length)), text]);
  }
  if (typeof value === "boolean") return Uint8Array.of(value ? 0xf5 : 0xf4);
  if (value === null) return Uint8Array.of(0xf6);
  if (value instanceof Uint8Array) return join([head(2, BigInt(value.length)), value]);
  if (Array.isArray(value)) return join([head(4, BigInt(value.length)), ...value.map(encode)]);
  if (value instanceof Map)
    return join([
      head(5, BigInt(value.size)),
      ...[...value].flatMap(([key, item]) => [encode(key), encode(item)]),
    ]);
  if ("raw" in value) return Uint8Array.from(Buffer.from(value.raw, "hex"));
  return join([head(6, BigInt(value.tag)), encode(value.value)]);
}

const bytes = (hexText: string) => Uint8Array.from(Buffer.from(hexText, "hex"));
const set = (items: Cbor[]): Cbor => ({ tag: 258, value: items });

/* ---------------------------------------------------------------------------------------------- */
/* The fixture world                                                                              */
/* ---------------------------------------------------------------------------------------------- */

/** The title validator's hash, which is also the title policy ID. */
export const TITLE_POLICY = "ab".repeat(28);
export const TITLE_ID = "ef".repeat(32);
export const TITLE_UNIT = TITLE_POLICY + TITLE_ID;
/** The title script's enterprise address on a test network. */
export const TITLE_ADDRESS = `70${TITLE_POLICY}`;
/** The fee sponsor: a base address with key credentials, on a test network. */
export const SPONSOR_ADDRESS = `00${"5a".repeat(28)}${"5b".repeat(28)}`;
/** Somebody else, on a test network. */
export const STRANGER_ADDRESS = `60${"99".repeat(28)}`;

export const HOLDER = "44".repeat(28);
export const CARRIER = "c0".repeat(28);
/** Stands in for the loan's one-time key hash where a test does not derive one. */
export const LENDER = "1e".repeat(28);

export const TITLE_REF: OutRef = { txHash: "11".repeat(32), outputIndex: 0 };
export const SPONSOR_REF: OutRef = { txHash: "33".repeat(32), outputIndex: 1 };
export const COLLATERAL_REF: OutRef = { txHash: "33".repeat(32), outputIndex: 2 };
export const SCRIPT_REF: OutRef = { txHash: "22".repeat(32), outputIndex: 0 };
export const REGISTRY_REF: OutRef = { txHash: "66".repeat(32), outputIndex: 0 };

/** 10 December 2026, 12:00 UTC. */
export const NOW_MS = Date.UTC(2026, 11, 10, 12, 0, 0);
export const SLOT_CONFIG = PREPROD_SLOT_CONFIG;
export const slotAt = (ms: number) => posixMsToSlot(BigInt(ms), SLOT_CONFIG);

export const ACTIVE_DATUM: TitleDatum = {
  version: 1n,
  carrier: CARRIER,
  blCommitment: "b1".repeat(32),
  docCommitment: "d0".repeat(32),
  holder: HOLDER,
  status: { kind: "Active" },
};

export const PLEDGE: Pledge = {
  lender: LENDER,
  claimCommitment: "cc".repeat(32),
  reportHash: "a9".repeat(32),
  enforceableAfter: BigInt(Date.UTC(2027, 2, 11, 0, 0, 0)),
};

export function titleUtxo(datum: TitleDatum = ACTIVE_DATUM, ref: OutRef = TITLE_REF): TitleUtxo {
  return {
    ref,
    address: TITLE_ADDRESS,
    lovelace: 2_000_000n,
    assets: new Map([[TITLE_UNIT, 1n]]),
    datum,
    datumCbor: "",
  };
}

const sponsorUtxo = (ref: OutRef, lovelace: bigint): ChainUtxo => ({
  ref,
  address: SPONSOR_ADDRESS,
  lovelace,
  assets: new Map(),
});

/* ---------------------------------------------------------------------------------------------- */
/* The transaction                                                                                */
/* ---------------------------------------------------------------------------------------------- */

export type OutputModel = {
  address: string;
  lovelace: bigint;
  assets?: Map<string, bigint>;
  /** Inline datum bytes, in hexadecimal. */
  datum?: string;
  datumHash?: string;
  scriptRef?: boolean;
};

export type TxModel = {
  inputs: OutRef[];
  outputs: OutputModel[];
  fee: bigint;
  ttl: number | undefined;
  validityStart?: number;
  collateral: OutRef[];
  collateralReturn: OutputModel | undefined;
  totalCollateral: bigint | undefined;
  requiredSigners: string[];
  referenceInputs: OutRef[];
  networkId: number | undefined;
  mint?: Map<string, bigint>;
  withdrawals?: number;
  certificates?: number;
  metadata?: boolean;
  /** Body fields added as they are: field number to value. */
  extraBody?: Map<number, Cbor>;
  redeemers: { tag: number; index: number; data: string }[];
};

function value(output: OutputModel): Cbor {
  if (!output.assets || output.assets.size === 0) return output.lovelace;
  const policies = new Map<string, Map<Cbor, Cbor>>();
  for (const [unit, quantity] of output.assets) {
    const policy = unit.slice(0, 56);
    const names = policies.get(policy) ?? new Map<Cbor, Cbor>();
    names.set(bytes(unit.slice(56)), quantity);
    policies.set(policy, names);
  }
  return [
    output.lovelace,
    new Map<Cbor, Cbor>([...policies].map(([policy, names]) => [bytes(policy), names])),
  ];
}

function outputCbor(output: OutputModel): Cbor {
  const fields = new Map<Cbor, Cbor>([
    [0, bytes(output.address)],
    [1, value(output)],
  ]);
  if (output.datum !== undefined) fields.set(2, [1, { tag: 24, value: bytes(output.datum) }]);
  else if (output.datumHash !== undefined) fields.set(2, [0, bytes(output.datumHash)]);
  if (output.scriptRef) fields.set(3, { tag: 24, value: bytes("8203 4101".replace(" ", "")) });
  return fields;
}

const refCbor = (ref: OutRef): Cbor => [bytes(ref.txHash), ref.outputIndex];

/** The model as transaction CBOR, in hexadecimal. */
export function encodeTx(model: TxModel): string {
  const body = new Map<Cbor, Cbor>();
  body.set(0, set(model.inputs.map(refCbor)));
  body.set(1, model.outputs.map(outputCbor));
  body.set(2, model.fee);
  if (model.ttl !== undefined) body.set(3, model.ttl);
  if (model.certificates)
    body.set(4, set(Array.from({ length: model.certificates }, () => [7, [0, bytes(HOLDER)], 2_000_000])));
  if (model.withdrawals) body.set(5, new Map<Cbor, Cbor>([[bytes(`e0${HOLDER}`), 0]]));
  if (model.metadata) body.set(7, bytes("0f".repeat(32)));
  if (model.validityStart !== undefined) body.set(8, model.validityStart);
  if (model.mint && model.mint.size > 0) {
    const mint = new Map<Cbor, Cbor>();
    for (const [unit, quantity] of model.mint)
      mint.set(bytes(unit.slice(0, 56)), new Map<Cbor, Cbor>([[bytes(unit.slice(56)), quantity]]));
    body.set(9, mint);
  }
  body.set(11, bytes("5d".repeat(32)));
  if (model.collateral.length > 0) body.set(13, set(model.collateral.map(refCbor)));
  if (model.requiredSigners.length > 0) body.set(14, set(model.requiredSigners.map(bytes)));
  if (model.networkId !== undefined) body.set(15, model.networkId);
  if (model.collateralReturn) body.set(16, outputCbor(model.collateralReturn));
  if (model.totalCollateral !== undefined) body.set(17, model.totalCollateral);
  if (model.referenceInputs.length > 0) body.set(18, set(model.referenceInputs.map(refCbor)));
  for (const [field, item] of model.extraBody ?? []) body.set(field, item);

  const witnesses = new Map<Cbor, Cbor>();
  if (model.redeemers.length > 0)
    witnesses.set(
      5,
      new Map<Cbor, Cbor>(
        model.redeemers.map((redeemer) => [
          [redeemer.tag, redeemer.index],
          [{ raw: redeemer.data }, [500_000, 200_000_000]],
        ]),
      ),
    );
  return Buffer.from(
    encode([body, witnesses, true, model.metadata ? new Map<Cbor, Cbor>([[674, "note"]]) : null]),
  ).toString("hex");
}

export type PledgeFixture = { model: TxModel; expectation: PledgeExpectation };

/**
 * The Pledge transaction a correct builder would make for `pledge` on `title`, and what the
 * bank expects of it. `nowMs` is the bank's clock; the transaction is valid for 9 minutes.
 */
export function pledgeFixture(
  options: { pledge?: Pledge; title?: TitleUtxo; nowMs?: number } = {},
): PledgeFixture {
  const pledge = options.pledge ?? PLEDGE;
  const title = options.title ?? titleUtxo();
  const nowMs = options.nowMs ?? NOW_MS;
  const inputs = [title.ref, SPONSOR_REF].sort((a, b) =>
    a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
  );
  const model: TxModel = {
    inputs,
    outputs: [
      {
        address: title.address,
        lovelace: title.lovelace,
        assets: new Map([[TITLE_UNIT, 1n]]),
        datum: expectedPledgedDatum(title.datum, pledge),
      },
      { address: SPONSOR_ADDRESS, lovelace: 49_500_000n },
    ],
    fee: 500_000n,
    ttl: slotAt(nowMs + 9 * 60_000),
    collateral: [COLLATERAL_REF],
    collateralReturn: { address: SPONSOR_ADDRESS, lovelace: 4_000_000n },
    totalCollateral: 1_000_000n,
    requiredSigners: [title.datum.holder, pledge.lender],
    referenceInputs: [SCRIPT_REF, REGISTRY_REF],
    networkId: 0,
    redeemers: [
      {
        tag: 0,
        index: inputs.findIndex((input) => input === title.ref),
        data: toCbor(encodeTitleAction({ kind: "Pledge", pledge })),
      },
    ],
  };
  const resolved = new Map<string, ChainUtxo>([
    [refKey(title.ref), title],
    [refKey(SPONSOR_REF), sponsorUtxo(SPONSOR_REF, 50_000_000n)],
    [refKey(COLLATERAL_REF), sponsorUtxo(COLLATERAL_REF, 5_000_000n)],
  ]);
  return {
    model,
    expectation: {
      nowMs,
      slotConfig: SLOT_CONFIG,
      title,
      titleUnit: TITLE_UNIT,
      pledge,
      feeSponsorAddress: SPONSOR_ADDRESS,
      resolved,
      allowedReferenceInputs: [SCRIPT_REF, REGISTRY_REF],
    },
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* Other title actions, and the token mint and burn (#39, #40)                                    */
/* ---------------------------------------------------------------------------------------------- */

/** The output that holds the tUSD-D script, and the token itself. TEST VALUES. */
export const DEPOSIT_SCRIPT_REF: OutRef = { txHash: "dd".repeat(32), outputIndex: 0 };
export const DEPOSIT_UNIT = `${"de".repeat(28)}745553442d44`;
/** An importer's wallet, on a test network. */
export const IMPORTER_ADDRESS = `60${"1b".repeat(28)}`;

/**
 * The transaction a correct builder would make for any action on a title: the title comes back
 * to its address with `datumAfter`, the redeemer is `redeemer`, and `signers` must sign.
 */
export function titleTxModel(input: {
  title: TitleUtxo;
  /** The title output's datum, as CBOR in hexadecimal. */
  datumAfter: string;
  /** The redeemer's data, as CBOR in hexadecimal. */
  redeemer: string;
  signers: string[];
  nowMs: number;
  /** The first slot the transaction is valid in (Enforce). */
  validityStart?: number;
}): TxModel {
  const { title } = input;
  const inputs = [title.ref, SPONSOR_REF].sort((a, b) =>
    a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
  );
  return {
    inputs,
    outputs: [
      {
        address: title.address,
        lovelace: title.lovelace,
        assets: new Map([[TITLE_UNIT, 1n]]),
        datum: input.datumAfter,
      },
      { address: SPONSOR_ADDRESS, lovelace: 49_500_000n },
    ],
    fee: 500_000n,
    ttl: slotAt(input.nowMs + 9 * 60_000),
    ...(input.validityStart === undefined ? {} : { validityStart: input.validityStart }),
    collateral: [COLLATERAL_REF],
    collateralReturn: { address: SPONSOR_ADDRESS, lovelace: 4_000_000n },
    totalCollateral: 1_000_000n,
    requiredSigners: input.signers,
    referenceInputs: [SCRIPT_REF, REGISTRY_REF],
    networkId: 0,
    redeemers: [{ tag: 0, index: inputs.findIndex((ref) => ref === title.ref), data: input.redeemer }],
  };
}

/** The facts every check is given about a transaction of the fixture world. */
export function spendFacts(title: TitleUtxo, nowMs = NOW_MS) {
  return {
    nowMs,
    slotConfig: SLOT_CONFIG,
    title,
    titleUnit: TITLE_UNIT,
    feeSponsorAddress: SPONSOR_ADDRESS,
    resolved: new Map<string, ChainUtxo>([
      [refKey(title.ref), title],
      [refKey(SPONSOR_REF), sponsorUtxo(SPONSOR_REF, 50_000_000n)],
      [refKey(COLLATERAL_REF), sponsorUtxo(COLLATERAL_REF, 5_000_000n)],
    ]),
    allowedReferenceInputs: [SCRIPT_REF, REGISTRY_REF],
  };
}

/** A mint of `quantity` tUSD-D to `recipient`, signed by `signer`, paid for by the fee sponsor. */
export function mintTxModel(input: {
  recipient: string;
  quantity: bigint;
  signer: string;
  nowMs: number;
}): TxModel {
  return {
    inputs: [SPONSOR_REF],
    outputs: [
      { address: input.recipient, lovelace: 1_500_000n, assets: new Map([[DEPOSIT_UNIT, input.quantity]]) },
      { address: SPONSOR_ADDRESS, lovelace: 48_000_000n },
    ],
    fee: 500_000n,
    ttl: slotAt(input.nowMs + 9 * 60_000),
    collateral: [COLLATERAL_REF],
    collateralReturn: { address: SPONSOR_ADDRESS, lovelace: 4_000_000n },
    totalCollateral: 1_000_000n,
    requiredSigners: [input.signer],
    referenceInputs: [DEPOSIT_SCRIPT_REF, REGISTRY_REF],
    networkId: 0,
    mint: new Map([[DEPOSIT_UNIT, input.quantity]]),
    redeemers: [{ tag: 1, index: 0, data: "d87980" }],
  };
}

/**
 * The in-place burn of a repayment: the output at the one-time address that holds the tokens is
 * spent, the tokens are burnt, and its ADA goes back to the same address.
 */
export function burnTxModel(input: {
  payment: ChainUtxo;
  quantity: bigint;
  signer: string;
  nowMs: number;
}): TxModel {
  const inputs = [input.payment.ref, SPONSOR_REF].sort((a, b) =>
    a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
  );
  return {
    inputs,
    outputs: [
      { address: input.payment.address, lovelace: input.payment.lovelace },
      { address: SPONSOR_ADDRESS, lovelace: 49_500_000n },
    ],
    fee: 500_000n,
    ttl: slotAt(input.nowMs + 9 * 60_000),
    collateral: [COLLATERAL_REF],
    collateralReturn: { address: SPONSOR_ADDRESS, lovelace: 4_000_000n },
    totalCollateral: 1_000_000n,
    requiredSigners: [input.signer],
    referenceInputs: [DEPOSIT_SCRIPT_REF, REGISTRY_REF],
    networkId: 0,
    mint: new Map([[DEPOSIT_UNIT, -input.quantity]]),
    redeemers: [{ tag: 1, index: 0, data: "d87980" }],
  };
}
