import type { IEvaluator, IFetcher, UTxO } from "@meshsdk/core";

import type { OutRef } from "../deployment.js";
import type { SlotConfig } from "../time.js";
import type { OutputReference, TitleDatum } from "../types.js";

/*
 * What the transaction builders take and give (DESIGN §5.6). Everything here is plain data: the
 * platform stores a `BuiltTx` and hands it to custody and to the bank node, and the importer's
 * page checks one before the wallet signs. The only imports are types.
 *
 * A builder never signs and never submits. It returns the unsigned transaction and the keys that
 * must sign it; each party adds its witness to the same body, and the fee sponsor signs last.
 */

export type Purpose = "issue" | "transfer" | "pledge" | "list" | "buy";

export type SignerRole = "carrier" | "holder" | "lender" | "buyer" | "feeSponsor";

/** A chain reader as Mesh takes it, which can also say what slot the chain tip is in. */
export type ChainProvider = IFetcher & {
  /** The slot of the latest block, read from the chain and never from the local clock. */
  tipSlot(): Promise<number>;
};

/**
 * The deployed validators a builder needs, each worked out from plutus.json and checked against
 * deployments/<network>.json (`deployedContracts`).
 */
export type DeployedContracts = {
  network: "preprod" | "devnet";
  networkId: 0;
  registry: {
    policyId: string;
    /** The auth NFT's asset name. */
    assetName: string;
    /** The registry script's enterprise address. */
    address: string;
  };
  deposit: {
    /** The tUSD-D policy ID. */
    policyId: string;
    assetName: string;
  };
  title: {
    /** The title policy ID, which is also the title script's hash. */
    policyId: string;
    /** The title script's enterprise address, where every title lives. */
    address: string;
    /** The output that holds the title script as a reference script. */
    referenceScript: OutRef;
    /** The size of that script in bytes: the fee counts it. */
    scriptSize: number;
  };
};

/** How long a transaction of each purpose stays valid, in milliseconds. */
export type ValidityWindows = Record<Purpose, number>;

export type BuildContext = {
  network: "preprod" | "devnet";
  deployment: DeployedContracts;
  /** Reads the chain: the title, the registry, the protocol parameters, the tip. */
  provider: ChainProvider;
  /** The network's slot clock (`PREPROD_SLOT_CONFIG`, or a devnet's from its genesis). */
  slotConfig: SlotConfig;
  /**
   * The fee sponsor, which pays for every transaction but Buy (DESIGN §5.5: a bank's own wallet
   * never funds or backs a Pledge, a Transfer or a List). `utxos` are outputs the caller has
   * reserved for this one transaction; a builder spends only those and never looks for others.
   */
  sponsor: {
    address: string;
    keyHash: string;
    utxos: UTxO[];
    /** One ADA-only output put up as collateral. */
    collateral: UTxO;
  };
  /**
   * Works out the execution units of the scripts. Left out, Mesh runs the scripts itself, on this
   * machine, against the outputs the provider gives it. Either way a transaction whose script
   * fails is never returned.
   */
  evaluator?: IEvaluator;
  /** Other validity windows than the defaults. Pledge's cannot be changed. */
  validityWindows?: Partial<Omit<ValidityWindows, "pledge">>;
};

/** What Buy needs beside the context: the importer's wallet, which pays for everything. */
export type Payer = {
  /** The wallet's address. Its payment key is the buyer. */
  address: string;
  utxos: UTxO[];
  /** One ADA-only output of the wallet put up as collateral. */
  collateral: UTxO;
};

/**
 * A transaction's validity range, with what each end means.
 *
 * `fromSlot` is inclusive: the transaction is valid in that slot, and a validator sees the lower
 * bound `fromMs`, the start of that slot, marked inclusive.
 * `toSlot` is exclusive: it is the first slot in which the transaction is no longer valid, and a
 * validator sees the upper bound `toMs`, the start of that slot.
 */
export type Validity = {
  fromSlot: number;
  toSlot: number;
  /** POSIX milliseconds: the start of `fromSlot`. */
  fromMs: bigint;
  /** POSIX milliseconds: the start of `toSlot`. */
  toMs: bigint;
};

export type RequiredSigner = { keyHash: string; role: SignerRole };

export type BuiltTx = {
  purpose: Purpose;
  /** The transaction in CBOR hexadecimal, with no witness. */
  unsignedTx: string;
  /** The hash of the body, which every witness signs. */
  txHash: string;
  /** Every key that must add a witness before the transaction is valid. */
  requiredSigners: RequiredSigner[];
  validity: Validity;
  /** The title token's asset name: 32 bytes in hexadecimal. */
  titleId: string;
  /** The title token as Mesh names it: the policy ID followed by the asset name. */
  titleUnit: string;
  /** The title output this transaction spends; null for Issue, which mints the title. */
  titleInput: OutputReference | null;
  /** The datum of the title output this transaction makes, for custody and the bank node to check. */
  expectedTitleDatum: TitleDatum | null;
  /** The execution units of all its scripts, added up. */
  exUnits: { mem: number; steps: number };
  /** Lovelace. */
  fee: bigint;
};

// --- Errors -------------------------------------------------------------------------------------

/** Why a request was refused before anything was built. */
export type InvalidStateCode =
  /** A key hash, a commitment or a hash is not the right number of bytes. */
  | "bad-input"
  /** The title is not in the status this action starts from. */
  | "wrong-status"
  /** The action would change nothing, or names the same party twice (new holder = holder). */
  | "same-party"
  /** A key is not in the registry in the role the action needs. */
  | "not-in-registry"
  /** The listing's terms break the rules (price, lender's amount). */
  | "bad-terms"
  /** The title is offered to another buyer than the payer. */
  | "not-the-buyer"
  /** The title is not offered for a payment in tUSD-D. */
  | "not-for-sale"
  /** The outputs given to pay with cannot be used: no seed, a collateral that is not ADA only. */
  | "bad-funds"
  /** The title output on the chain is not one this deployment's validator would let move. */
  | "bad-title-utxo";

/** The request cannot be met from the title's state on the chain: nobody is asked to sign. */
export class InvalidStateError extends Error {
  override name = "InvalidStateError";
  constructor(
    readonly purpose: Purpose,
    readonly code: InvalidStateCode,
    message: string,
  ) {
    super(`${purpose}: ${message}`);
  }
}

/** A script refused the transaction when it was evaluated, or it costs more than a transaction may. */
export class ScriptEvaluationError extends Error {
  override name = "ScriptEvaluationError";
  constructor(
    readonly purpose: Purpose,
    /** Which redeemer failed, as the evaluator names it (`spend[0]`), when it says. */
    readonly redeemer: { tag: string; index: number } | null,
    /** The evaluator's own message. */
    readonly evaluatorMessage: string,
  ) {
    super(
      `${purpose}: script evaluation failed${redeemer ? ` at ${redeemer.tag}[${redeemer.index}]` : ""}: ${evaluatorMessage}`,
    );
  }
}

/** No validity range fits: the deadline is too near, or the window asked for is too long. */
export class ValidityWindowError extends Error {
  override name = "ValidityWindowError";
  constructor(
    readonly purpose: Purpose,
    message: string,
  ) {
    super(`${purpose}: ${message}`);
  }
}

/** The title, or the registry, is not on the chain where the deployment says it lives. */
export class ChainStateError extends Error {
  override name = "ChainStateError";
}

/** A built transaction is not what the builder meant to build. It is never returned. */
export class BuiltTxCheckError extends Error {
  override name = "BuiltTxCheckError";
  constructor(
    readonly purpose: Purpose,
    message: string,
  ) {
    super(`${purpose}: the built transaction was not returned: ${message}`);
  }
}
