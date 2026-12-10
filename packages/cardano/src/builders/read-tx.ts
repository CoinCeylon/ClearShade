import { core } from "@meshsdk/core";

import type { OutRef } from "../deployment.js";

/*
 * A transaction's own bytes, read back as plain data. The builders read what they built before
 * they return it, custody and the bank node read what they are asked to sign, and the tests
 * assert on it. Nothing is taken from the builder's intentions: only from the CBOR.
 */

export type TxOutputView = {
  /** Bech32. */
  address: string;
  lovelace: bigint;
  /** Every token, by unit (policy ID followed by asset name). */
  assets: Record<string, bigint>;
  /** The inline datum's CBOR in hexadecimal, when there is one. */
  inlineDatum: string | null;
  /** True when the output names a datum by hash only. */
  hasDatumHash: boolean;
  /** True when the output carries a reference script. */
  hasReferenceScript: boolean;
};

export type RedeemerView = {
  /** `spend`, `mint`, … as the ledger numbers them: 0 spend, 1 mint. */
  tag: "spend" | "mint" | "other";
  index: number;
  /** The redeemer's CBOR in hexadecimal. */
  data: string;
  exUnits: { mem: number; steps: number };
};

export type TxView = {
  /** The hash of the body. */
  txHash: string;
  inputs: OutRef[];
  referenceInputs: OutRef[];
  collateral: OutRef[];
  collateralReturn: TxOutputView | null;
  totalCollateral: bigint | null;
  outputs: TxOutputView[];
  /** Minted (positive) and burned (negative) quantities, by unit. */
  mint: Record<string, bigint>;
  /** The key hashes the body requires to sign. */
  requiredSigners: string[];
  /** `invalidBefore`: the first slot the transaction is valid in. */
  validFromSlot: number | null;
  /** `invalidHereafter`: the first slot the transaction is no longer valid in. */
  validToSlot: number | null;
  fee: bigint;
  redeemers: RedeemerView[];
  /** How many key witnesses the transaction carries. A built transaction carries none. */
  witnessCount: number;
  /**
   * The transaction's validity flag. It is true on everything built here: a transaction marked
   * invalid would let the node take the collateral instead of refusing it.
   */
  isValid: boolean;
  /** True when the body has certificates, withdrawals, votes, proposals or a donation. */
  hasOtherParts: boolean;
};

const ref = (input: core.TransactionInput): OutRef => ({
  txHash: String(input.transactionId()),
  outputIndex: Number(input.index()),
});

function output(out: core.TransactionOutput): TxOutputView {
  const assets: Record<string, bigint> = {};
  for (const [assetId, quantity] of out.amount().multiasset() ?? []) assets[String(assetId)] = quantity;
  const datum = out.datum();
  return {
    address: String(out.address().toBech32()),
    lovelace: out.amount().coin(),
    assets,
    // `toCbor()` gives hexadecimal text under a branded type.
    inlineDatum: (datum?.asInlineData()?.toCbor() as string | undefined) ?? null,
    hasDatumHash: datum?.asDataHash() !== undefined,
    hasReferenceScript: out.scriptRef() !== undefined,
  };
}

/**
 * Reads a transaction from its CBOR in hexadecimal.
 * @throws when the bytes are not a transaction
 */
export function readTransaction(txHex: string): TxView {
  const tx = core.Transaction.fromCbor(core.TxCBOR(txHex));
  const body = tx.body();
  const witnesses = tx.witnessSet();
  const mint: Record<string, bigint> = {};
  for (const [assetId, quantity] of body.mint() ?? []) mint[String(assetId)] = quantity;
  const tags = ["spend", "mint"] as const;
  const slot = (value: unknown) => (value === undefined ? null : Number(value));
  const collateralReturn = body.collateralReturn();
  return {
    txHash: String(tx.getId()),
    inputs: body.inputs().values().map(ref),
    referenceInputs: (body.referenceInputs()?.values() ?? []).map(ref),
    collateral: (body.collateral()?.values() ?? []).map(ref),
    collateralReturn: collateralReturn ? output(collateralReturn) : null,
    totalCollateral: body.totalCollateral() ?? null,
    outputs: body.outputs().map(output),
    mint,
    requiredSigners: (body.requiredSigners()?.values() ?? []).map((hash) => String(hash.value())),
    validFromSlot: slot(body.validityStartInterval()),
    validToSlot: slot(body.ttl()),
    fee: body.fee(),
    redeemers: (witnesses.redeemers()?.values() ?? []).map((redeemer) => ({
      tag: tags[Number(redeemer.tag())] ?? "other",
      index: Number(redeemer.index()),
      data: redeemer.data().toCbor() as string,
      exUnits: { mem: Number(redeemer.exUnits().mem()), steps: Number(redeemer.exUnits().steps()) },
    })),
    witnessCount: witnesses.vkeys()?.size() ?? 0,
    isValid: tx.isValid(),
    hasOtherParts:
      body.certs() !== undefined ||
      body.withdrawals() !== undefined ||
      body.votingProcedures() !== undefined ||
      body.proposalProcedures() !== undefined ||
      body.donation() !== undefined,
  };
}

/** A key witness of a transaction: the public key and its signature, in hexadecimal. */
export type KeyWitness = { publicKey: string; signature: string };

/** The key witnesses a transaction carries. */
export function readKeyWitnesses(txHex: string): KeyWitness[] {
  const witnesses = core.Transaction.fromCbor(core.TxCBOR(txHex)).witnessSet().vkeys()?.toCore() ?? [];
  return witnesses.map(([publicKey, signature]) => ({
    publicKey: String(publicKey),
    signature: String(signature),
  }));
}
