/*
 * The fee sponsor (issue #32, steps 3 and 4; DESIGN §5.5).
 *
 * The sponsor's wallet pays the fee and puts up the collateral of every transaction but Buy, so
 * that no bank's wallet ever appears in a Pledge (threat T10). Three things live here:
 *
 *   the key      read once, at start, from the file named by FEE_SPONSOR_SKEY_FILE (the key file
 *                `pnpm keys:generate` writes for the role `fee-sponsor`). It is held inside the
 *                signer this file returns and nowhere else: never logged, never returned, never
 *                put in an error.
 *   the pool     the sponsor's ADA-only outputs. One fee output and one collateral output are
 *                reserved per transaction, under a database lock, and stay reserved while the
 *                transaction's row is not final.
 *   the policy   the sponsor signs last, and only a transaction the platform built and stored,
 *                with every other witness present, whose body is the stored one, and which
 *                returns all of the sponsor's ADA to the sponsor except the fee.
 */
import { readFile } from "node:fs/promises";

import type { UTxO } from "@meshsdk/core";
import { z } from "zod";

import { keyHashOf, readWitnessSet, type KeyWitness } from "../transactions/tx-bytes.js";

/** The fee sponsor's signer. `witness` is called by `sponsorWitness` below and by nothing else. */
export type FeeSponsor = {
  /** bech32, as the key file records it. */
  address: string;
  keyHash: string;
  /** This key's witness over the transaction's ID. */
  witness(txCbor: string): Promise<KeyWitness>;
};

export class SponsorError extends Error {
  override name = "SponsorError";
  constructor(
    readonly code:
      | "key-file-unreadable"
      | "key-file-invalid"
      | "key-file-mismatch"
      | "pool-exhausted"
      | "not-built"
      | "witness-missing"
      | "body-changed"
      | "funds-leave"
      | "input-not-reserved",
    message: string,
  ) {
    super(message);
  }
}

/** The key file of a role, as `pnpm keys:generate` writes it. */
const KeyFile = z.looseObject({
  mnemonic: z.string().regex(/^[a-z]+(?: [a-z]+){11,23}$/),
  address: z.string().regex(/^addr_test1[02-9ac-hj-np-z]+$/),
  keyHash: z.string().regex(/^[0-9a-f]{56}$/),
});

/** A signer for a recovery phrase. The phrase stays inside the wallet this makes. */
export async function feeSponsorFromMnemonic(
  words: string[],
  expected?: { address: string; keyHash: string },
): Promise<FeeSponsor> {
  const { deserializeAddress, MeshWallet } = await import("@meshsdk/core");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const keyHash = deserializeAddress(address).pubKeyHash;
  if (expected !== undefined && (expected.address !== address || expected.keyHash !== keyHash))
    throw new SponsorError(
      "key-file-mismatch",
      "the fee sponsor's key file does not match the wallet it opens",
    );
  return {
    address,
    keyHash,
    witness: async (txCbor) => {
      // A partial signature: the witness set alone. The transaction is not changed.
      const witnessSet = await wallet.signTx(txCbor, true, false);
      const own = readWitnessSet(witnessSet).find((witness) => keyHashOf(witness.publicKey) === keyHash);
      if (own === undefined)
        throw new SponsorError("key-file-mismatch", "the fee sponsor's wallet did not sign with its key");
      return own;
    },
  };
}

/**
 * Reads the fee sponsor's key file and opens its signer. Errors name the problem and never the
 * file's content: it holds a recovery phrase.
 */
export async function loadFeeSponsor(path: string): Promise<FeeSponsor> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new SponsorError("key-file-unreadable", "the fee sponsor's key file cannot be read");
  }
  let parsed;
  try {
    parsed = KeyFile.safeParse(JSON.parse(text));
  } catch {
    throw new SponsorError("key-file-invalid", "the fee sponsor's key file is not a key file");
  }
  if (!parsed.success)
    throw new SponsorError("key-file-invalid", "the fee sponsor's key file is not a key file");
  return feeSponsorFromMnemonic(parsed.data.mnemonic.split(" "), parsed.data);
}

// --- The pool -----------------------------------------------------------------------------------

export const refOf = (utxo: UTxO): string => `${utxo.input.txHash}#${utxo.input.outputIndex}`;

const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0");
const adaOnly = (utxo: UTxO): boolean =>
  utxo.output.amount.every((held) => held.unit === "lovelace") &&
  utxo.output.plutusData === undefined &&
  utxo.output.scriptRef === undefined;

/** A collateral output holds 5 ADA or a little more; anything from this size up pays fees. */
export const COLLATERAL_MIN_LOVELACE = 5_000_000n;
export const FEE_MIN_LOVELACE = 8_000_000n;

export type Reservation = { fee: UTxO; collateral: UTxO; refs: string[] };

export type PoolState = { freeFee: number; freeCollateral: number; balance: bigint };

/** The sponsor's ADA-only outputs that no open transaction has reserved, split by what they are for. */
export function freeOutputs(utxos: readonly UTxO[], reserved: ReadonlySet<string>) {
  const free = utxos.filter((utxo) => adaOnly(utxo) && !reserved.has(refOf(utxo)));
  const bySize = [...free].sort((a, b) =>
    lovelaceOf(a) < lovelaceOf(b) ? -1 : lovelaceOf(a) > lovelaceOf(b) ? 1 : 0,
  );
  // The smallest outputs of at least 5 ADA are collateral; the fee comes from larger ones.
  const collateral = bySize.filter(
    (utxo) => lovelaceOf(utxo) >= COLLATERAL_MIN_LOVELACE && lovelaceOf(utxo) < FEE_MIN_LOVELACE,
  );
  const fee = bySize.filter((utxo) => lovelaceOf(utxo) >= FEE_MIN_LOVELACE);
  return { fee, collateral };
}

/**
 * One fee output and one collateral output that nothing else has reserved.
 * @throws SponsorError `pool-exhausted` when either kind has run out
 */
export function pickOutputs(utxos: readonly UTxO[], reserved: ReadonlySet<string>): Reservation {
  const { fee, collateral } = freeOutputs(utxos, reserved);
  // With no small output left, a second fee output stands in as collateral.
  const chosenFee = fee[0];
  const chosenCollateral = collateral[0] ?? fee[1];
  if (chosenFee === undefined || chosenCollateral === undefined)
    throw new SponsorError("pool-exhausted", "no fee sponsor output is free");
  return { fee: chosenFee, collateral: chosenCollateral, refs: [refOf(chosenFee), refOf(chosenCollateral)] };
}

export function poolState(utxos: readonly UTxO[], reserved: ReadonlySet<string>): PoolState {
  const { fee, collateral } = freeOutputs(utxos, reserved);
  return {
    freeFee: fee.length,
    freeCollateral: collateral.length,
    balance: utxos.reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n),
  };
}

// --- The signing policy -------------------------------------------------------------------------

/** What the policy is told about the transaction: all of it from the stored row and from the chain. */
export type SponsorCheck = {
  status: string;
  /** The stored unsigned transaction. */
  txCbor: string;
  /** The stored transaction ID. */
  txHash: string;
  /** The body hash of `txCbor`, computed from its own bytes. */
  bodyHash: string;
  /** Every required signer but the sponsor, and whether its witness is stored. */
  others: { keyHash: string; present: boolean }[];
  /** The outputs this row reserved. */
  reserved: readonly string[];
  /** What the transaction spends, as its bytes say, with what the chain says each input holds. */
  inputs: { ref: string; address: string | null; lovelace: bigint }[];
  outputs: { address: string; lovelace: bigint }[];
  fee: bigint;
  /** The title script's address: the one place besides the sponsor where the sponsor's ADA may go. */
  titleAddress: string;
};

/** The most ADA a transaction may put into a title output from the sponsor's funds: a new title's deposit. */
export const MAX_TITLE_DEPOSIT_LOVELACE = 5_000_000n;

/**
 * The sponsor's witness, or a refusal. The sponsor signs last: a built transaction, with every
 * other witness present, whose bytes are the stored ones, which spends of the sponsor's outputs
 * only those reserved for it and gives all of their ADA back to the sponsor except the fee.
 */
export async function sponsorWitness(sponsor: FeeSponsor, check: SponsorCheck): Promise<KeyWitness> {
  if (check.status !== "built")
    throw new SponsorError("not-built", "the fee sponsor signs a built transaction only");
  if (check.others.some((signer) => !signer.present))
    throw new SponsorError("witness-missing", "the fee sponsor signs last: a witness is still missing");
  if (check.bodyHash !== check.txHash)
    throw new SponsorError("body-changed", "the transaction is not the one that was stored");
  let spent = 0n;
  for (const input of check.inputs) {
    if (input.address !== sponsor.address) continue;
    if (!check.reserved.includes(input.ref))
      throw new SponsorError(
        "input-not-reserved",
        "the transaction spends a fee sponsor output it did not reserve",
      );
    spent += input.lovelace;
  }
  const returned = check.outputs
    .filter((output) => output.address === sponsor.address)
    .reduce((sum, output) => sum + output.lovelace, 0n);
  // What a title output holds beyond what the title input brought: the deposit of a new title.
  const atTitle = (list: { address: string | null; lovelace: bigint }[]) =>
    list.filter((item) => item.address === check.titleAddress).reduce((sum, item) => sum + item.lovelace, 0n);
  const deposit = atTitle(check.outputs) - atTitle(check.inputs);
  const allowed = deposit > 0n ? deposit : 0n;
  // Everything the sponsor put in comes back, less the fee and less that deposit, which is small.
  if (allowed > MAX_TITLE_DEPOSIT_LOVELACE || returned + check.fee + allowed < spent)
    throw new SponsorError("funds-leave", "the transaction sends the fee sponsor's ADA somewhere else");
  return sponsor.witness(check.txCbor);
}
