/*
 * The signing policy (#31, saga step 8; DESIGN §9, threat T12).
 *
 * The platform builds the Pledge transaction and the bank's one-time key signs it. The platform
 * is not trusted: this file decides, from the transaction's bytes and from what the bank itself
 * approved and read from the chain, whether the key signs. Any difference from the expectation
 * is a refusal. Nothing is ever fixed up, and there is no way round it: no flag, no mode, no
 * caller-supplied exception.
 *
 * `checkPledgeTx` is a pure function. It reads no chain and no clock: the caller gives it the
 * title as the chain shows it now, every input of the transaction as the chain shows it, and
 * the time.
 */
import {
  decodeTitleDatum,
  encodeTitleAction,
  encodeTitleDatum,
  fromCbor,
  slotToPosixMs,
  toCbor,
  type Pledge,
  type SlotConfig,
  type TitleDatum,
} from "@clearshade/cardano/codecs";

import { addressNetwork, isScriptAddress } from "../chain/address.js";
import { refKey, type ChainUtxo, type TitleUtxo } from "../chain/reader.js";
import { decodeTx, TxDecodeError, type DecodedTx, type OutRef, type TxOutput } from "../chain/tx-decode.js";

/** How long a Pledge transaction may stay valid (DESIGN §7.1), and the clock margin on top. */
export const MAX_VALIDITY_MS = 10 * 60_000;
export const CLOCK_MARGIN_MS = 60_000;

/** Every reason the policy can refuse for. Each has a test that produces it. */
export const REFUSALS = {
  undecodable: "The transaction cannot be decoded",
  wrong_network: "The transaction is not for the Preprod test network",
  title_not_active: "The title is not Active on the chain",
  wrong_title_input: "The transaction does not spend the expected title output",
  unknown_input: "An input is not an unspent output the chain knows",
  extra_script_input: "The transaction spends a script output other than the title",
  foreign_input: "An input other than the title does not belong to the fee sponsor",
  foreign_collateral: "The collateral does not belong to the fee sponsor",
  foreign_reference_input: "A reference input is not the title script or the registry",
  title_output_count: "There is not exactly one output at the title address",
  title_output_assets: "The title output does not hold exactly the title token and ADA",
  title_output_ada: "The title output holds less ADA than the title input",
  title_output_no_datum: "The title output has no inline datum",
  title_output_script_ref: "The title output carries a script",
  datum_unreadable: "The title output's datum is not a title datum",
  wrong_status: "The new datum is not Pledged",
  wrong_lender: "The pledge names another lender than this loan's one-time key",
  wrong_claim_commitment: "The pledge's claim commitment is not this loan's",
  wrong_report_hash: "The pledge's report hash is not the report this bank verified",
  wrong_enforceable_after: "The pledge's enforcement date is not the approved one",
  changed_immutable_fields: "The carrier, the commitments, the holder or the version would change",
  datum_bytes_differ: "The new datum is not byte for byte the one this bank encodes",
  wrong_redeemer: "The redeemer is not Pledge with exactly this pledge, on the title input",
  extra_payment_output: "An output pays someone other than the fee sponsor, or carries tokens",
  mint_present: "The transaction mints or burns",
  withdrawals_present: "The transaction withdraws rewards",
  certificates_present: "The transaction carries certificates",
  governance_present: "The transaction carries votes, proposals or a treasury field",
  metadata_present: "The transaction carries metadata",
  wrong_required_signers: "The required signers are not exactly the holder and the one-time key",
  missing_upper_bound: "The transaction has no upper validity bound",
  validity_too_long: "The transaction stays valid longer than 10 minutes",
} as const;

export type RefusalCode = keyof typeof REFUSALS;
export type PolicyRefusal = { code: RefusalCode; message: string };

export type PledgeExpectation = {
  /** The local time, POSIX milliseconds. Used only for the "no later than 10 minutes" bound. */
  nowMs: number;
  slotConfig: SlotConfig;
  /** The title output as the chain shows it now, found by its policy token. */
  title: TitleUtxo;
  /** The token's unit: the title policy ID then the title ID. */
  titleUnit: string;
  /** The pledge this bank approved: its one-time key, its claim commitment, its report, its date. */
  pledge: Pledge;
  /** The fee sponsor's address bytes, in hexadecimal: the only other party to the transaction. */
  feeSponsorAddress: string;
  /** Every input and collateral input of the transaction as the chain shows it, by out-ref. */
  resolved: ReadonlyMap<string, ChainUtxo>;
  /** The reference inputs a Pledge may read: the title script's output and the registry. */
  allowedReferenceInputs: readonly OutRef[];
};

export type PolicyVerdict =
  { ok: true; txHash: string; ttlSlot: number } | { ok: false; reasons: PolicyRefusal[] };

/** The datum the bank expects after the pledge: the title as it is, with status Pledged. */
export function expectedPledgedDatum(datum: TitleDatum, pledge: Pledge): string {
  return toCbor(encodeTitleDatum({ ...datum, status: { kind: "Pledged", pledge } }));
}

const sameRef = (a: OutRef, b: OutRef) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;

function datumReasons(found: string, expectation: PledgeExpectation, add: (code: RefusalCode) => void): void {
  const { title, pledge } = expectation;
  if (found === expectedPledgedDatum(title.datum, pledge)) return;

  let datum: TitleDatum;
  try {
    datum = decodeTitleDatum(fromCbor(found));
  } catch {
    add("datum_unreadable");
    return;
  }
  const before = title.datum;
  if (
    datum.version !== before.version ||
    datum.carrier !== before.carrier ||
    datum.blCommitment !== before.blCommitment ||
    datum.docCommitment !== before.docCommitment ||
    datum.holder !== before.holder
  )
    add("changed_immutable_fields");
  if (datum.status.kind !== "Pledged") {
    add("wrong_status");
  } else {
    const offered = datum.status.pledge;
    if (offered.lender !== pledge.lender) add("wrong_lender");
    if (offered.claimCommitment !== pledge.claimCommitment) add("wrong_claim_commitment");
    if (offered.reportHash !== pledge.reportHash) add("wrong_report_hash");
    if (offered.enforceableAfter !== pledge.enforceableAfter) add("wrong_enforceable_after");
  }
  // Whatever the fields say, the bytes are what the validator and every reader will see.
  add("datum_bytes_differ");
}

const onlyAda = (output: TxOutput) => output.assets.size === 0;

/**
 * Checks an unsigned Pledge transaction against what the bank approved. Returns `ok` with the
 * transaction's ID and its upper-bound slot, or every reason it is refused for.
 */
export function checkPledgeTx(cborHex: string, expectation: PledgeExpectation): PolicyVerdict {
  const reasons = new Map<RefusalCode, PolicyRefusal>();
  const add = (code: RefusalCode) => reasons.set(code, { code, message: REFUSALS[code] });
  const refused = (): PolicyVerdict => ({ ok: false, reasons: [...reasons.values()] });

  let tx: DecodedTx;
  try {
    tx = decodeTx(cborHex);
  } catch (error) {
    if (!(error instanceof TxDecodeError)) throw error;
    add("undecodable");
    return refused();
  }
  const { title, pledge, feeSponsorAddress } = expectation;

  // The chain's own view of the title: only an Active title can be pledged.
  if (title.datum.status.kind !== "Active") add("title_not_active");

  // Network: Preprod is network 0. The field is optional in a transaction; the addresses are not.
  if (tx.networkId !== undefined && tx.networkId !== 0) add("wrong_network");
  for (const output of [...tx.outputs, ...(tx.collateralReturn ? [tx.collateralReturn] : [])])
    if (addressNetwork(output.address) !== 0) add("wrong_network");

  // Inputs: the title, and the fee sponsor's own outputs. Nothing else.
  if (!tx.inputs.some((input) => sameRef(input, title.ref))) add("wrong_title_input");
  for (const input of tx.inputs) {
    if (sameRef(input, title.ref)) continue;
    const utxo = expectation.resolved.get(refKey(input));
    if (utxo === undefined) {
      add("unknown_input");
      continue;
    }
    if (isScriptAddress(utxo.address)) add("extra_script_input");
    if (utxo.address !== feeSponsorAddress) add("foreign_input");
  }
  for (const input of tx.collateral) {
    const utxo = expectation.resolved.get(refKey(input));
    if (utxo === undefined) add("unknown_input");
    else if (utxo.address !== feeSponsorAddress || utxo.assets.size > 0) add("foreign_collateral");
  }
  if (
    tx.collateralReturn &&
    (tx.collateralReturn.address !== feeSponsorAddress || !onlyAda(tx.collateralReturn))
  )
    add("foreign_collateral");
  for (const input of tx.referenceInputs)
    if (!expectation.allowedReferenceInputs.some((allowed) => sameRef(allowed, input)))
      add("foreign_reference_input");

  // Outputs: the title back at its own address, and the fee sponsor's change.
  const titleOutputs = tx.outputs.filter((output) => output.address === title.address);
  if (titleOutputs.length !== 1) add("title_output_count");
  for (const output of titleOutputs) {
    if (output.assets.size !== 1 || output.assets.get(expectation.titleUnit) !== 1n)
      add("title_output_assets");
    if (output.lovelace < title.lovelace) add("title_output_ada");
    if (output.hasScriptRef) add("title_output_script_ref");
    if (output.inlineDatum === undefined) add("title_output_no_datum");
    else datumReasons(output.inlineDatum, expectation, add);
  }
  for (const output of tx.outputs) {
    if (output.address === title.address) continue;
    if (output.address !== feeSponsorAddress || !onlyAda(output)) add("extra_payment_output");
  }

  // The redeemer: Pledge, with exactly this pledge, on the title input and on nothing else.
  const titleIndex = tx.inputs.findIndex((input) => sameRef(input, title.ref));
  const expectedRedeemer = toCbor(encodeTitleAction({ kind: "Pledge", pledge }));
  const [redeemer] = tx.redeemers;
  if (
    tx.redeemers.length !== 1 ||
    redeemer === undefined ||
    redeemer.tag !== 0 ||
    redeemer.index !== titleIndex ||
    redeemer.data !== expectedRedeemer
  )
    add("wrong_redeemer");

  // Nothing else may ride along.
  if (tx.mint.size > 0) add("mint_present");
  if (tx.withdrawals > 0) add("withdrawals_present");
  if (tx.certificates > 0) add("certificates_present");
  if (tx.governance) add("governance_present");
  if (tx.hasAuxiliaryData) add("metadata_present");

  // Who must sign: the holder, who agrees to the pledge, and this loan's one-time key.
  const signers = [...tx.requiredSigners].sort();
  const expectedSigners = [title.datum.holder, pledge.lender].sort();
  if (signers.length !== 2 || signers[0] !== expectedSigners[0] || signers[1] !== expectedSigners[1])
    add("wrong_required_signers");

  // The window: closed, and closed soon. A claim is given up only after this bound has passed
  // on the chain, so an open or a distant bound would leave the claim hanging on a transaction
  // that can still land.
  if (tx.ttl === undefined) {
    add("missing_upper_bound");
  } else {
    let boundMs: bigint | undefined;
    try {
      boundMs = slotToPosixMs(tx.ttl, expectation.slotConfig);
    } catch {
      add("validity_too_long");
    }
    if (boundMs !== undefined && boundMs > BigInt(expectation.nowMs + MAX_VALIDITY_MS + CLOCK_MARGIN_MS))
      add("validity_too_long");
  }

  if (reasons.size > 0 || tx.ttl === undefined) return refused();
  return { ok: true, txHash: tx.txHash, ttlSlot: tx.ttl };
}
