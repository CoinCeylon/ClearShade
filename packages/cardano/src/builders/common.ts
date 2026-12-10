import {
  deserializeAddress,
  MeshTxBuilder,
  pubKeyAddress,
  serializeAddressObj,
  TxBuildError,
  type Asset,
  type UTxO,
} from "@meshsdk/core";

import { toCbor } from "../plutus-cbor.js";
import type { PlutusJson } from "../plutus-json.js";
import { encodeTitleDatum } from "../codecs/title.js";
import { HASH_BYTES, KEY_HASH_BYTES } from "../codecs/sizes.js";
import type { OutputReference, TitleDatum } from "../types.js";
import type { RegistryUtxo, TitleUtxo } from "../chain/find.js";
import { readTransaction, type TxOutputView, type TxView } from "./read-tx.js";
import {
  BuiltTxCheckError,
  InvalidStateError,
  ScriptEvaluationError,
  type BuildContext,
  type BuiltBase,
  type BuiltTx,
  type InvalidStateCode,
  type Purpose,
  type RequiredSigner,
  type TitlePurpose,
  type Validity,
} from "./types.js";

/*
 * What every builder shares: checking its inputs, assembling the transaction with Mesh, turning a
 * failed evaluation into a `ScriptEvaluationError`, and reading the built transaction back to
 * check it is the one that was meant before it is returned.
 */

/**
 * The ADA locked with every title. It must cover the minimum for the largest datum a title can
 * get later (Listed with a pledge and bank-confirmed terms), since the minimum grows with the
 * datum. That minimum is about 2.75 ADA at Preprod's price per byte, so 3 ADA covers it by about
 * a quarter of an ADA (a test holds the figure). The validator never lets the ADA on a title go
 * down; it may go up.
 */
export const TITLE_LOVELACE = 3_000_000n;

const HEX = /^(?:[0-9a-f]{2})*$/;

export function refuser(purpose: Purpose) {
  return (code: InvalidStateCode, message: string) => new InvalidStateError(purpose, code, message);
}

/** Refuses anything but `size` bytes in lower-case hexadecimal. */
export function requireBytes(purpose: Purpose, value: unknown, size: number, what: string): string {
  if (typeof value !== "string" || !HEX.test(value) || value.length !== size * 2)
    throw new InvalidStateError(
      purpose,
      "bad-input",
      `${what} must be ${size} bytes in lower-case hexadecimal${typeof value === "string" && HEX.test(value) ? `, not ${value.length / 2}` : ""}`,
    );
  return value;
}

/**
 * A key hash of exactly 28 bytes. The validator does not check the length of a holder, and a
 * title whose holder is not a real key hash can never be moved again, so the builders refuse it.
 */
export const requireKeyHash = (purpose: Purpose, value: unknown, what: string): string =>
  requireBytes(purpose, value, KEY_HASH_BYTES, what);

export const requireHash = (purpose: Purpose, value: unknown, what: string): string =>
  requireBytes(purpose, value, HASH_BYTES, what);

export const lovelaceOf = (utxo: UTxO): bigint =>
  utxo.output.amount.reduce(
    (sum, asset) => (asset.unit === "lovelace" ? sum + BigInt(asset.quantity) : sum),
    0n,
  );

const sameRef = (a: OutputReference, b: OutputReference) =>
  a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const refOf = (utxo: UTxO): OutputReference => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});

/** The enterprise address of a key on a test network: the key alone, with no staking part. */
export const enterpriseKeyAddress = (keyHash: string): string =>
  serializeAddressObj(pubKeyAddress(keyHash), 0);

/** The payment key hash of a test-network key address, or undefined for any other address. */
export function paymentKeyHash(address: string): string | undefined {
  if (!address.startsWith("addr_test1")) return undefined;
  try {
    const { pubKeyHash } = deserializeAddress(address);
    return /^[0-9a-f]{56}$/.test(pubKeyHash) ? pubKeyHash : undefined;
  } catch {
    return undefined;
  }
}

/** Refuses a collateral that is not one ADA-only output without datum or script. */
export function requireCollateral(purpose: Purpose, collateral: UTxO | undefined, whose: string): UTxO {
  if (
    !collateral ||
    collateral.output.amount.some((asset) => asset.unit !== "lovelace") ||
    lovelaceOf(collateral) === 0n ||
    collateral.output.plutusData ||
    collateral.output.dataHash ||
    collateral.output.scriptRef
  )
    throw new InvalidStateError(
      purpose,
      "bad-funds",
      `${whose} collateral must be one output holding only ADA`,
    );
  return collateral;
}

/** A title datum as Mesh takes it, and its CBOR. */
export function titleDatumCbor(datum: TitleDatum): { json: PlutusJson; cbor: string } {
  const json = encodeTitleDatum(datum);
  return { json, cbor: toCbor(json) };
}

// --- Assembling ---------------------------------------------------------------------------------

/** Who pays: the fee sponsor for everything but Buy, the importer's wallet for Buy. */
export type Funding = { address: string; utxos: UTxO[]; collateral: UTxO };

export type Plan = {
  purpose: Purpose;
  funding: Funding;
  validity: Validity;
  /** The keys the validator checks: they go into the body's required signers. */
  signers: RequiredSigner[];
  /** Outputs the builder already read, handed to Mesh so that it evaluates against the same data. */
  known: UTxO[];
  /** The reserved outputs Mesh may add to pay with, when not all of them (Issue spends its seed itself). */
  selectFrom?: UTxO[];
  /** Adds the purpose's own parts: inputs, mint, outputs. */
  compose: (tx: MeshTxBuilder) => void;
  /**
   * Builds without evaluating any script: the redeemers keep the units the plan declared. Only the
   * demo of a transfer that the node refuses builds this way (refused-transfer-demo.ts).
   */
  withoutEvaluation?: true;
};

/** Which redeemer an evaluator's message names: `Spend[0]`, `mint:0`. */
function failedRedeemer(message: string): { tag: string; index: number } | null {
  const match = /\b(spend|mint)\s*[[:]\s*(\d+)/i.exec(message);
  return match?.[1] && match[2] ? { tag: match[1].toLowerCase(), index: Number(match[2]) } : null;
}

/**
 * Builds the transaction of a plan and evaluates its scripts. Returns the unsigned transaction,
 * read back from its own bytes.
 * @throws ScriptEvaluationError when a script refuses it or it costs more than a transaction may
 */
export async function assemble(ctx: BuildContext, plan: Plan): Promise<{ unsignedTx: string; view: TxView }> {
  const { purpose, funding, validity } = plan;
  if (ctx.network === "devnet" && !ctx.evaluator && !plan.withoutEvaluation)
    throw new Error(
      "a devnet build needs ctx.evaluator: Mesh's own evaluator knows the slot clock of public networks only",
    );
  const tx = new MeshTxBuilder({
    fetcher: ctx.provider,
    ...(ctx.network === "preprod" ? { network: "preprod" as const } : {}),
    // `null` turns Mesh's evaluation off; left out, Mesh evaluates on this machine.
    ...(plan.withoutEvaluation ? { evaluator: null } : ctx.evaluator ? { evaluator: ctx.evaluator } : {}),
  });
  for (const utxo of [...plan.known, ...funding.utxos, funding.collateral]) tx.inputForEvaluation(utxo);
  plan.compose(tx);
  for (const { keyHash } of plan.signers) tx.requiredSignerHash(keyHash);
  const { collateral } = funding;
  tx.txInCollateral(
    collateral.input.txHash,
    collateral.input.outputIndex,
    collateral.output.amount,
    collateral.output.address,
  )
    .setCollateralReturnAddress(funding.address)
    .invalidBefore(validity.fromSlot)
    .invalidHereafter(validity.toSlot)
    .changeAddress(funding.address)
    .selectUtxosFrom(plan.selectFrom ?? funding.utxos);

  let unsignedTx: string;
  try {
    unsignedTx = await tx.complete();
  } catch (error) {
    // A script refused the transaction, or (Mesh compares the units with the protocol's maximum
    // for one transaction) the scripts cost more than a transaction may.
    if (TxBuildError.is(error, "EVALUATION_FAILED") || TxBuildError.is(error, "EXUNITS_EXCEEDED"))
      throw new ScriptEvaluationError(purpose, failedRedeemer(error.message), error.message);
    throw error;
  }
  return { unsignedTx, view: readTransaction(unsignedTx) };
}

// --- Checking what was built --------------------------------------------------------------------

export type Expected = {
  purpose: Purpose;
  funding: Funding;
  validity: Validity;
  /** The keys the body requires to sign. */
  signers: RequiredSigner[];
  /** The title script's address: no output goes there but the title's. */
  titleAddress: string;
  /** The title output the transaction spends; null for Issue and for tUSD-D. */
  titleInput: { ref: OutputReference; address: string; lovelace: bigint } | null;
  /** Issue: the reserved output whose reference names the title. It must be spent. */
  seed?: OutputReference;
  /** A burn in place: the one output at the one-time address that it frees. It must be spent. */
  burnInput?: OutputReference;
  /**
   * The title output the transaction makes. Null when it makes none: Surrender burns the title,
   * and a tUSD-D transaction has no title; then no output at all may go to the title script.
   */
  titleOutput: { address: string; unit: string; minLovelace: bigint; datumCbor: string } | null;
  /** What is minted or burned, by unit; nothing when empty. */
  mint: Record<string, bigint>;
  /** The reference inputs, in any order. */
  referenceInputs: OutputReference[];
  /**
   * Outputs to others than the payer, in order, after the title output if there is one. A null
   * `datumCbor` means the output must carry no datum.
   */
  payments: { address: string; unit: string; quantity: bigint; datumCbor: string | null }[];
};

/**
 * Refuses a built transaction that is not the one meant. These are the rules the validator
 * enforces on every title output, checked here on the bytes so that nothing is handed out for
 * signing that the chain would refuse, or that spends or pays what nobody asked for:
 *   - it spends the title (if any) and outputs reserved by the payer, and nothing else;
 *   - the collateral is the one given;
 *   - exactly one output goes to the title script, at exactly the spent title's address, holding
 *     the title token and only ADA, at least as much ADA as before, with the expected datum
 *     inline and no reference script;
 *   - the payments are the expected ones, each with its tag; every other output is the payer's
 *     change, and none carries a reference script;
 *   - it mints exactly what was meant, and has no certificate, withdrawal, vote or donation;
 *   - its validity range and required signers are the ones worked out; it carries no witness.
 */
export function checkBuilt(view: TxView, expected: Expected): void {
  const { purpose, funding, titleInput, titleOutput, titleAddress, burnInput } = expected;
  const refuse = (message: string) => new BuiltTxCheckError(purpose, message);
  const show = (ref: OutputReference) => `${ref.txHash}#${ref.outputIndex}`;

  // Inputs.
  const reserved = funding.utxos.map(refOf);
  for (const input of view.inputs)
    if (
      !(titleInput && sameRef(input, titleInput.ref)) &&
      !(burnInput && sameRef(input, burnInput)) &&
      !reserved.some((ref) => sameRef(ref, input))
    )
      throw refuse(`it spends ${show(input)}, which is neither the title nor an output reserved for it`);
  if (titleInput && !view.inputs.some((input) => sameRef(input, titleInput.ref)))
    throw refuse("it does not spend the title");
  const { seed } = expected;
  if (seed && !view.inputs.some((input) => sameRef(input, seed)))
    throw refuse("it does not spend the seed the title is named after");
  if (burnInput && !view.inputs.some((input) => sameRef(input, burnInput)))
    throw refuse("it does not spend the output whose tUSD-D it burns");
  if (
    view.collateral.length !== 1 ||
    !view.collateral.every((ref) => sameRef(ref, refOf(funding.collateral)))
  )
    throw refuse("its collateral is not the one given");
  // Without a stated total, a failing script would take the collateral whole.
  if (view.totalCollateral === null) throw refuse("it does not state how much collateral may be taken");
  if (view.collateralReturn && view.collateralReturn.address !== funding.address)
    throw refuse("its collateral change does not go back to the payer");

  // The title output, or none at all.
  if (titleInput && titleInput.address !== titleAddress)
    throw refuse("the title it spends is not at the title script's address");
  let rest = view.outputs;
  if (titleOutput) {
    if (titleOutput.address !== titleAddress)
      throw refuse("the title would not go back to exactly the address it is spent from");
    const [first, ...others] = view.outputs;
    if (!first || first.address !== titleAddress) throw refuse("its first output is not the title's");
    rest = others;
    const tokens = Object.entries(first.assets);
    if (tokens.length !== 1 || tokens[0]?.[0] !== titleOutput.unit || tokens[0][1] !== 1n)
      throw refuse("the title output does not hold exactly the title token beside its ADA");
    if (first.lovelace < titleOutput.minLovelace)
      throw refuse(
        `the title output holds ${first.lovelace} lovelace, less than the ${titleOutput.minLovelace} it must keep`,
      );
    if (first.inlineDatum !== titleOutput.datumCbor)
      throw refuse("the title output's inline datum is not the expected one");
    if (first.hasReferenceScript) throw refuse("the title output carries a reference script");
  }
  if (rest.some((out) => out.address === titleAddress))
    throw refuse(
      titleOutput ? "more than one output goes to the title script" : "an output goes to the title script",
    );

  // Payments, then the payer's change.
  const isPayment = (out: TxOutputView, payment: Expected["payments"][number]) =>
    out.address === payment.address &&
    Object.keys(out.assets).length === 1 &&
    out.assets[payment.unit] === payment.quantity &&
    out.inlineDatum === payment.datumCbor &&
    !out.hasDatumHash;
  expected.payments.forEach((payment, index) => {
    const out = rest[index];
    if (!out || !isPayment(out, payment))
      throw refuse(`the payment to ${payment.address} is not the output it should be (payment ${index + 1})`);
  });
  for (const out of rest.slice(expected.payments.length))
    if (out.address !== funding.address)
      throw refuse(`an output goes to ${out.address}, which nobody asked for`);
  if (view.outputs.some((out) => out.hasReferenceScript))
    throw refuse("an output carries a reference script");

  // Mint and other parts.
  const minted = Object.entries(view.mint);
  const meant = Object.entries(expected.mint);
  if (minted.length !== meant.length || meant.some(([unit, quantity]) => view.mint[unit] !== quantity))
    throw refuse("it does not mint exactly what was meant");
  if (view.hasOtherParts) throw refuse("it has a certificate, a withdrawal, a vote or a donation");

  // Reference inputs, validity, signers, witnesses.
  if (
    view.referenceInputs.length !== expected.referenceInputs.length ||
    !expected.referenceInputs.every((ref) => view.referenceInputs.some((input) => sameRef(input, ref)))
  )
    throw refuse("its reference inputs are not the expected ones");
  if (view.validFromSlot !== expected.validity.fromSlot || view.validToSlot !== expected.validity.toSlot)
    throw refuse("its validity range is not the one worked out");
  const signers = expected.signers.map((signer) => signer.keyHash);
  if (
    view.requiredSigners.length !== new Set(signers).size ||
    !signers.every((hash) => view.requiredSigners.includes(hash))
  )
    throw refuse("its required signers are not the expected ones");
  if (view.witnessCount !== 0) throw refuse("it already carries a witness");
  if (!view.isValid) throw refuse("it is marked invalid, which would let the node take the collateral");
}

/**
 * Checks the built transaction against what was expected of it, and gives what every result
 * carries. Nothing is returned for a transaction that fails the check.
 */
export function finish(
  unsignedTx: string,
  view: TxView,
  expected: Expected,
  requiredSigners: RequiredSigner[],
): BuiltBase {
  checkBuilt(view, expected);
  return {
    unsignedTx,
    txHash: view.txHash,
    requiredSigners,
    validity: expected.validity,
    exUnits: view.redeemers.reduce(
      (sum, redeemer) => ({ mem: sum.mem + redeemer.exUnits.mem, steps: sum.steps + redeemer.exUnits.steps }),
      { mem: 0, steps: 0 },
    ),
    fee: view.fee,
  };
}

/** The result of a builder that acts on a title. */
export function builtTx(
  unsignedTx: string,
  view: TxView,
  expected: Expected & { purpose: TitlePurpose },
  extra: {
    titleId: string;
    titleUnit: string;
    expectedTitleDatum: TitleDatum | null;
    requiredSigners: RequiredSigner[];
  },
): BuiltTx {
  return {
    ...finish(unsignedTx, view, expected, extra.requiredSigners),
    purpose: expected.purpose,
    titleId: extra.titleId,
    titleUnit: extra.titleUnit,
    titleInput: expected.titleInput?.ref ?? null,
    expectedTitleDatum: extra.expectedTitleDatum,
  };
}

/** The fee sponsor as the payer of a transaction. */
export function sponsorFunding(ctx: BuildContext, purpose: Purpose): Funding {
  return {
    address: ctx.sponsor.address,
    utxos: ctx.sponsor.utxos,
    collateral: requireCollateral(purpose, ctx.sponsor.collateral, "the fee sponsor's"),
  };
}

/** The signers of a sponsored transaction: those the validator checks, then the fee sponsor, last. */
export const withSponsor = (ctx: BuildContext, signers: RequiredSigner[]): RequiredSigner[] => [
  ...signers,
  { keyHash: ctx.sponsor.keyHash, role: "feeSponsor" },
];

// --- The parts of a title spend -----------------------------------------------------------------

/** The amount of a UTxO as Mesh takes it for an output. */
const amountOf = (utxo: UTxO): Asset[] => utxo.output.amount;

/**
 * Adds the spend of a title and, unless `nextDatum` is null, its continuing output: the same
 * address, the same token, the same ADA, the new datum inline, and no reference script.
 * `units` declares the redeemer's execution units for a build that evaluates nothing.
 */
export function spendTitle(
  tx: MeshTxBuilder,
  ctx: BuildContext,
  title: TitleUtxo,
  redeemer: PlutusJson,
  nextDatum: PlutusJson | null,
  units?: { mem: number; steps: number },
): void {
  const { referenceScript, scriptSize, policyId } = ctx.deployment.title;
  tx.spendingPlutusScriptV3()
    .txIn(title.ref.txHash, title.ref.outputIndex, amountOf(title.utxo), title.utxo.output.address, 0)
    .txInInlineDatumPresent()
    .txInRedeemerValue(redeemer, "JSON", units)
    .spendingTxInReference(referenceScript.txHash, referenceScript.outputIndex, String(scriptSize), policyId);
  if (nextDatum === null) return;
  // Exactly the input's address, and exactly its value: the ADA never goes down.
  tx.txOut(title.utxo.output.address, amountOf(title.utxo)).txOutInlineDatumValue(nextDatum, "JSON");
}

/** Adds the registry as a reference input: read by the script, not spent. */
export function referenceRegistry(tx: MeshTxBuilder, registry: RegistryUtxo): void {
  tx.readOnlyTxInReference(registry.ref.txHash, registry.ref.outputIndex, 0);
}

/** What `checkBuilt` expects of a spend that returns the title to its script. */
export function expectedSpend(
  ctx: BuildContext,
  title: TitleUtxo,
  datumCbor: string,
): Pick<Expected, "titleAddress" | "titleInput" | "titleOutput" | "mint"> {
  return {
    titleAddress: ctx.deployment.title.address,
    titleInput: { ref: title.ref, address: title.utxo.output.address, lovelace: title.lovelace },
    titleOutput: {
      address: title.utxo.output.address,
      unit: title.unit,
      minLovelace: title.lovelace,
      datumCbor,
    },
    mint: {},
  };
}
