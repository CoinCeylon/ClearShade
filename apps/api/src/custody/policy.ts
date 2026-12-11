/*
 * The signing policy: does this transaction do exactly what the intent allows, and nothing else?
 *
 * `checkTransaction` looks only at the decoded transaction (which comes from the bytes that will be
 * signed), at `expected` (worked out when the intent was recorded, from the approved request and
 * the chain) and at what the chain says each input is. Nothing the caller says beside the
 * transaction is used. Every rule either holds or the transaction is refused with a code.
 *
 * What makes this enough: the inputs that may be spent, every output, the mint, the signers and the
 * validity window are all fixed. A transaction that passes can move one title in one way and pay
 * change to the fee sponsor; it cannot spend what a custody key owns, pay anyone else, mint or burn
 * anything else, or stay valid for longer than the intent allows.
 */
import { describeAddress } from "./address.js";
import type { Asset, ChainOutput, DatumCodec, DecodedOutput, DecodedTx, OutRef, SlotClock } from "./ports.js";

export const REFUSALS = [
  "undecodable-transaction",
  "script-validity-flag",
  "unknown-body-field",
  "withdrawals-present",
  "certificates-present",
  "governance-present",
  "auxiliary-data-present",
  "wrong-network",
  "duplicate-input",
  "missing-expected-input",
  "input-unresolved",
  "second-title-input",
  "input-from-custody-address",
  "input-not-from-fee-sponsor",
  "collateral-not-from-fee-sponsor",
  "title-output-missing",
  "title-output-duplicated",
  "title-output-wrong-address",
  "title-output-value-mismatch",
  "datum-mismatch",
  "unexpected-output",
  "unexpected-mint",
  "missing-upper-bound",
  "validity-too-long",
  "required-signers-mismatch",
  "fee-too-high",
  "unexpected-redeemer",
] as const;
export type PolicyRefusal = (typeof REFUSALS)[number];

export type ExpectedTitleOutput = {
  /** The title script's enterprise address, as bytes in hexadecimal. */
  address: string;
  policyId: string;
  assetName: string;
  /** The least ADA the output must keep (the ADA of the input it continues), as a decimal string. */
  minLovelace: string;
  /** The exact bytes of the inline datum, in hexadecimal. */
  datumCbor: string;
};

/** The transaction an intent allows. Stored as JSON, so amounts and times are decimal strings. */
export type Expected = {
  /** Outputs that must be spent: the title's UTxO, or the seed of a new title. */
  spends: OutRef[];
  /** The title output the transaction must make, or null when the title is burned. */
  titleOutput: ExpectedTitleOutput | null;
  /** The exact mint: empty except for an issue (+1) and a surrender (−1). */
  mint: { policyId: string; assetName: string; quantity: string }[];
  /** The latest moment the transaction may still be valid, POSIX milliseconds. */
  maxValidToMs: string;
  /** The exact set of key hashes that must sign. */
  requiredSigners: string[];
  /** The redeemers the action needs, as canonical CBOR in hexadecimal, or null where there is none. */
  redeemers: { spend: string | null; mint: string | null };
};

export type PolicyContext = {
  titlePolicyId: string;
  /** The fee sponsor's address, as bytes in hexadecimal: the only other party a transaction may involve. */
  feeSponsorAddress: string;
  /** Every key hash custody holds. Nothing at an address of one of them may be spent. */
  custodyKeyHashes: ReadonlySet<string>;
  maxFeeLovelace: bigint;
  slotClock: SlotClock;
  datumCodec: DatumCodec;
  /** What the chain says each input and collateral input is, by `refKey`. Null: the chain has no such output. */
  resolved: ReadonlyMap<string, ChainOutput | null>;
};

export type PolicyResult = { ok: true } | { ok: false; reason: PolicyRefusal };

export const refKey = (ref: OutRef): string => `${ref.txHash}#${ref.outputIndex}`;

const refuse = (reason: PolicyRefusal): PolicyResult => ({ ok: false, reason });

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && new Set(a).size === a.length && a.every((item) => b.includes(item));

const assetKey = (asset: { policyId: string; assetName: string; quantity: bigint | string }): string =>
  `${asset.policyId}.${asset.assetName}=${String(asset.quantity)}`;

/** The order the ledger keeps inputs in, which is the order redeemer indexes count in. */
function sortedInputs(inputs: readonly OutRef[]): OutRef[] {
  return [...inputs].sort((a, b) =>
    a.txHash === b.txHash ? a.outputIndex - b.outputIndex : a.txHash < b.txHash ? -1 : 1,
  );
}

export function checkTransaction(tx: DecodedTx, expected: Expected, context: PolicyContext): PolicyResult {
  const titleScript = context.titlePolicyId;
  const touchesTitle = (output: DecodedOutput | ChainOutput): boolean => {
    const info = describeAddress(output.address);
    return (
      (info?.payment.kind === "script" && info.payment.hash === titleScript) ||
      output.assets.some((asset) => asset.policyId === titleScript)
    );
  };

  // Fields a custody transaction never has.
  if (!tx.isValid) return refuse("script-validity-flag");
  if (tx.unknownBodyFields.length > 0) return refuse("unknown-body-field");
  if (tx.withdrawals > 0) return refuse("withdrawals-present");
  if (tx.certificates > 0) return refuse("certificates-present");
  if (tx.votingProcedures > 0 || tx.proposalProcedures > 0 || tx.treasury)
    return refuse("governance-present");
  if (tx.auxiliaryData) return refuse("auxiliary-data-present");

  // Test networks only.
  if (tx.networkId !== null && tx.networkId !== 0) return refuse("wrong-network");
  const paid = tx.collateralReturn === null ? tx.outputs : [...tx.outputs, tx.collateralReturn];
  for (const output of paid) {
    const info = describeAddress(output.address);
    if (info === undefined) return refuse("unexpected-output");
    if (info.networkId !== 0) return refuse("wrong-network");
  }

  // Inputs: the expected ones, and beyond them only the fee sponsor's.
  const inputKeys = tx.inputs.map(refKey);
  if (new Set(inputKeys).size !== inputKeys.length) return refuse("duplicate-input");
  const expectedSpends = new Set(expected.spends.map(refKey));
  for (const spend of expectedSpends) if (!inputKeys.includes(spend)) return refuse("missing-expected-input");
  const notSponsors = (ref: OutRef, otherwise: PolicyRefusal): PolicyRefusal | undefined => {
    const output = context.resolved.get(refKey(ref));
    if (output === undefined || output === null) return "input-unresolved";
    if (output.address === context.feeSponsorAddress && !touchesTitle(output)) return undefined;
    const info = describeAddress(output.address);
    if (touchesTitle(output)) return "second-title-input";
    if (info?.payment.kind === "key" && context.custodyKeyHashes.has(info.payment.hash))
      return "input-from-custody-address";
    return otherwise;
  };
  for (const input of tx.inputs) {
    if (expectedSpends.has(refKey(input))) continue;
    const problem = notSponsors(input, "input-not-from-fee-sponsor");
    if (problem !== undefined) return refuse(problem);
  }
  for (const input of tx.collateralInputs) {
    const problem = notSponsors(input, "collateral-not-from-fee-sponsor");
    if (problem !== undefined) return refuse(problem);
  }
  if (tx.collateralReturn !== null && tx.collateralReturn.address !== context.feeSponsorAddress)
    return refuse("unexpected-output");

  // Outputs: the one title output, exactly; every other output is change to the fee sponsor.
  const title = expected.titleOutput;
  const atTitleAddress =
    title === null ? [] : tx.outputs.filter((output) => output.address === title.address);
  const others =
    title === null ? tx.outputs : tx.outputs.filter((output) => output.address !== title.address);
  // A title token or the title script anywhere else: the title has been sent to another place.
  if (others.some(touchesTitle)) return refuse("title-output-wrong-address");
  if (title !== null) {
    if (atTitleAddress.length === 0) return refuse("title-output-missing");
    if (atTitleAddress.length > 1) return refuse("title-output-duplicated");
    const [output] = atTitleAddress;
    if (output === undefined) return refuse("title-output-missing");
    const token: Asset = { policyId: title.policyId, assetName: title.assetName, quantity: 1n };
    const exactlyTheToken =
      output.assets.length === 1 && output.assets.every((asset) => assetKey(asset) === assetKey(token));
    if (!exactlyTheToken || output.hasScriptRef || output.lovelace < BigInt(title.minLovelace))
      return refuse("title-output-value-mismatch");
    if (output.datum.kind !== "inline" || output.datum.cbor !== title.datumCbor)
      return refuse("datum-mismatch");
  }
  if (others.some((output) => output.address !== context.feeSponsorAddress))
    return refuse("unexpected-output");

  // The mint, exactly.
  if (!sameSet(tx.mint.map(assetKey), expected.mint.map(assetKey))) return refuse("unexpected-mint");

  // A finite validity window that ends no later than the intent allows.
  if (tx.validToSlot === null) return refuse("missing-upper-bound");
  let validToMs: bigint;
  try {
    validToMs = context.slotClock.slotToMs(tx.validToSlot);
  } catch {
    return refuse("validity-too-long");
  }
  if (validToMs > BigInt(expected.maxValidToMs)) return refuse("validity-too-long");

  // The signers, exactly.
  if (!sameSet(tx.requiredSigners, expected.requiredSigners)) return refuse("required-signers-mismatch");

  if (tx.fee > context.maxFeeLovelace) return refuse("fee-too-high");

  // The redeemers the action needs, and no others. (What the transaction does is already fixed by
  // the checks above; this refuses one that is presented with a different or unknown action.)
  const wanted = new Map<string, string>();
  if (expected.redeemers.spend !== null) {
    const [titleInput] = expected.spends;
    const index =
      titleInput === undefined ? -1 : sortedInputs(tx.inputs).map(refKey).indexOf(refKey(titleInput));
    wanted.set(`spend:${index}`, expected.redeemers.spend);
  }
  if (expected.redeemers.mint !== null) {
    const policies = [...new Set(tx.mint.map((asset) => asset.policyId))].sort();
    wanted.set(`mint:${policies.indexOf(titleScript)}`, expected.redeemers.mint);
  }
  if (tx.redeemers.length !== wanted.size) return refuse("unexpected-redeemer");
  for (const redeemer of tx.redeemers) {
    const canonical = wanted.get(`${redeemer.purpose}:${redeemer.index}`);
    if (canonical === undefined) return refuse("unexpected-redeemer");
    let presented: string;
    try {
      presented =
        redeemer.purpose === "spend"
          ? context.datumCodec.canonicalTitleAction(redeemer.dataCbor)
          : context.datumCodec.canonicalTitleMint(redeemer.dataCbor);
    } catch {
      return refuse("unexpected-redeemer");
    }
    if (presented !== canonical) return refuse("unexpected-redeemer");
    wanted.delete(`${redeemer.purpose}:${redeemer.index}`);
  }

  return { ok: true };
}
