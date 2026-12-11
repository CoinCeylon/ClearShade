/*
 * The signing policy (#31, saga step 8; #39; DESIGN §9, threat T12).
 *
 * The platform builds every title transaction and one of the bank's keys signs it. The platform
 * is not trusted: this file decides, from the transaction's bytes and from what the bank itself
 * approved and read from the chain, whether the key signs. Any difference from the expectation
 * is a refusal. Nothing is ever fixed up, and there is no way round it: no flag, no mode, no
 * caller-supplied exception.
 *
 * Every title action goes through one core, `checkTitleSpend`: the only script input is the
 * title, it comes back to its own address with exactly the datum the bank encodes itself, the
 * redeemer is exactly the expected one, everything else belongs to the fee sponsor, nothing is
 * minted or withdrawn, the required signers are exactly the expected ones, and the transaction
 * stops being valid soon. `checkPledgeTx` is the Pledge; title-actions.ts has the others.
 *
 * These are pure functions. They read no chain and no clock: the caller gives the title as the
 * chain shows it now, every input of the transaction as the chain shows it, and the time.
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

/** How long a title transaction may stay valid (DESIGN §7.1), and the clock margin on top. */
export const MAX_VALIDITY_MS = 10 * 60_000;
export const CLOCK_MARGIN_MS = 60_000;
/**
 * How long each action's transaction may stay valid: the one place that says so. Ten minutes for
 * everything, and two hours for a ConfirmRelease only, because the Mode A release is signed in
 * turn by the buyer's bank, the holder and the lender, each after people have decided. Two hours
 * is the most the platform builds one for (its RELEASE_WINDOW_MINUTES) and the most its custody
 * signs. The limit is chosen by the check of the action, never by the transaction or a caller.
 */
export const VALIDITY_LIMIT_MS = Object.freeze({
  default: MAX_VALIDITY_MS,
  confirmRelease: 120 * 60_000,
} as const);
export type ValidityLimit = keyof typeof VALIDITY_LIMIT_MS;

/** Every reason the policy can refuse for. Each has a test that produces it. */
export const REFUSALS = {
  undecodable: "The transaction cannot be decoded",
  wrong_network: "The transaction is not for the Preprod test network",
  title_not_active: "The title is not Active on the chain",
  wrong_title_status: "The title on the chain is not in the state this action starts from",
  wrong_title_input: "The transaction does not spend the expected title output",
  unknown_input: "An input is not an unspent output the chain knows",
  extra_script_input: "The transaction spends a script output other than the title",
  foreign_input: "An input other than the title does not belong to the fee sponsor",
  foreign_collateral: "The collateral does not belong to the fee sponsor",
  foreign_reference_input: "A reference input is not one this action may read",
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
  wrong_redeemer: "The redeemer is not the expected action, on the title input",
  extra_payment_output: "An output pays someone other than the fee sponsor, or carries tokens",
  mint_present: "The transaction mints or burns",
  wrong_mint: "The transaction does not mint or burn exactly what was asked for",
  wrong_recipient_output: "The tokens do not go, whole and alone, to the expected address",
  withdrawals_present: "The transaction withdraws rewards",
  certificates_present: "The transaction carries certificates",
  governance_present: "The transaction carries votes, proposals or a treasury field",
  metadata_present: "The transaction carries metadata",
  wrong_required_signers: "The required signers are not exactly the expected ones",
  missing_upper_bound: "The transaction has no upper validity bound",
  validity_too_long:
    "The transaction stays valid longer than this action allows (10 minutes; 120 for a release)",
  valid_past_expiry: "The transaction could still be valid when the listing has expired",
  starts_before_enforceable_after: "The transaction could be valid before the enforcement date",
} as const;

export type RefusalCode = keyof typeof REFUSALS;
export type PolicyRefusal = { code: RefusalCode; message: string };

export type PolicyVerdict =
  { ok: true; txHash: string; ttlSlot: number } | { ok: false; reasons: PolicyRefusal[] };

/** What every check needs: the time, and the chain's own view of what the transaction touches. */
export type SpendFacts = {
  /** The local time, POSIX milliseconds. Used only for the "no later than 10 minutes" bound. */
  nowMs: number;
  slotConfig: SlotConfig;
  /** The fee sponsor's address bytes, in hexadecimal: the only other party to the transaction. */
  feeSponsorAddress: string;
  /** Every input and collateral input of the transaction as the chain shows it, by out-ref. */
  resolved: ReadonlyMap<string, ChainUtxo>;
  /** The reference inputs the action may read: the scripts' outputs and the registry. */
  allowedReferenceInputs: readonly OutRef[];
};

export type TitleFacts = SpendFacts & {
  /** The title output as the chain shows it now, found by its policy token. */
  title: TitleUtxo;
  /** The token's unit: the title policy ID then the title ID. */
  titleUnit: string;
};

export type PledgeExpectation = TitleFacts & {
  /** The pledge this bank approved: its one-time key, its claim commitment, its report, its date. */
  pledge: Pledge;
};

type Add = (code: RefusalCode) => void;

/** What one title action expects of its transaction, beyond what every action does. */
export type TitleSpend = TitleFacts & {
  /** Whether the title on the chain is in the state the action starts from, and the refusal if not. */
  startsFrom: { ok: boolean; refusal: RefusalCode };
  /** The datum of the title output, as CBOR in hexadecimal, encoded by the bank itself. */
  expectedDatum: string;
  /** Says why a datum that is not the expected one differs. Left out: only that it differs. */
  explainDatum?: (found: string, add: Add) => void;
  /** The redeemer's data as CBOR in hexadecimal, or a test of it when one field is not the bank's. */
  redeemer: string | ((data: string) => boolean);
  /** Exactly these key hashes, in any order. */
  requiredSigners: readonly string[];
  /** Which limit the window is held to. Left out: ten minutes. Only a ConfirmRelease names another. */
  validityLimit?: ValidityLimit;
  /** The transaction must stop being valid before this moment (a listing's `expires_at`). */
  validBeforeMs?: bigint;
  /** The transaction must not be valid before this moment (a pledge's `enforceable_after`). */
  validFromMs?: bigint;
};

/** The datum the bank expects after the pledge: the title as it is, with status Pledged. */
export function expectedPledgedDatum(datum: TitleDatum, pledge: Pledge): string {
  return toCbor(encodeTitleDatum({ ...datum, status: { kind: "Pledged", pledge } }));
}

const sameRef = (a: OutRef, b: OutRef) => a.txHash === b.txHash && a.outputIndex === b.outputIndex;
const onlyAda = (output: TxOutput) => output.assets.size === 0;

function pledgeDatumReasons(found: string, title: TitleUtxo, pledge: Pledge, add: Add): void {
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

/** Collects refusals for one transaction and turns them into a verdict. */
function collector() {
  const reasons = new Map<RefusalCode, PolicyRefusal>();
  const add: Add = (code) => reasons.set(code, { code, message: REFUSALS[code] });
  const refused = (): PolicyVerdict => ({ ok: false, reasons: [...reasons.values()] });
  return { reasons, add, refused };
}

function decodeOr(cborHex: string, add: Add): DecodedTx | undefined {
  try {
    return decodeTx(cborHex);
  } catch (error) {
    if (!(error instanceof TxDecodeError)) throw error;
    add("undecodable");
    return undefined;
  }
}

/** The checks every transaction gets, whatever it does: who pays, what rides along, the window. */
function commonChecks(
  tx: DecodedTx,
  facts: SpendFacts,
  /** The inputs the action itself spends, which its own checks judge. */
  actionSpends: (input: OutRef) => boolean,
  add: Add,
  /** How long this action's transaction may stay valid. Ten minutes unless the action's check says otherwise. */
  maxValidityMs: number = MAX_VALIDITY_MS,
): void {
  const { feeSponsorAddress } = facts;

  // Network: Preprod is network 0. The field is optional in a transaction; the addresses are not.
  if (tx.networkId !== undefined && tx.networkId !== 0) add("wrong_network");
  for (const output of [...tx.outputs, ...(tx.collateralReturn ? [tx.collateralReturn] : [])])
    if (addressNetwork(output.address) !== 0) add("wrong_network");

  // Inputs: beside what the action itself spends, the fee sponsor's own outputs. Nothing else.
  for (const input of tx.inputs) {
    if (actionSpends(input)) continue;
    const utxo = facts.resolved.get(refKey(input));
    if (utxo === undefined) {
      add("unknown_input");
      continue;
    }
    if (isScriptAddress(utxo.address)) add("extra_script_input");
    if (utxo.address !== feeSponsorAddress) add("foreign_input");
  }
  for (const input of tx.collateral) {
    const utxo = facts.resolved.get(refKey(input));
    if (utxo === undefined) add("unknown_input");
    else if (utxo.address !== feeSponsorAddress || utxo.assets.size > 0) add("foreign_collateral");
  }
  if (
    tx.collateralReturn &&
    (tx.collateralReturn.address !== feeSponsorAddress || !onlyAda(tx.collateralReturn))
  )
    add("foreign_collateral");
  for (const input of tx.referenceInputs)
    if (!facts.allowedReferenceInputs.some((allowed) => sameRef(allowed, input)))
      add("foreign_reference_input");

  // Nothing else may ride along.
  if (tx.withdrawals > 0) add("withdrawals_present");
  if (tx.certificates > 0) add("certificates_present");
  if (tx.governance) add("governance_present");
  if (tx.hasAuxiliaryData) add("metadata_present");

  // The window: closed, and closed soon. A claim is given up only after this bound has passed
  // on the chain, so an open or a distant bound would leave the bank's state hanging on a
  // transaction that can still land.
  if (tx.ttl === undefined) {
    add("missing_upper_bound");
  } else {
    let boundMs: bigint | undefined;
    try {
      boundMs = slotToPosixMs(tx.ttl, facts.slotConfig);
    } catch {
      add("validity_too_long");
    }
    // Before the limit and the margin have passed: a window that reaches that moment is too long.
    if (boundMs !== undefined && boundMs >= BigInt(facts.nowMs + maxValidityMs + CLOCK_MARGIN_MS))
      add("validity_too_long");
  }
}

function signersMatch(tx: DecodedTx, expected: readonly string[]): boolean {
  const found = [...tx.requiredSigners].sort();
  const wanted = [...new Set(expected)].sort();
  return found.length === wanted.length && found.every((signer, index) => signer === wanted[index]);
}

/**
 * Checks an unsigned transaction that spends one title against what the bank expects of it.
 * Returns `ok` with the transaction's ID and its upper-bound slot, or every reason it is refused.
 */
export function checkTitleSpend(cborHex: string, spend: TitleSpend): PolicyVerdict {
  const { reasons, add, refused } = collector();
  const tx = decodeOr(cborHex, add);
  if (tx === undefined) return refused();
  const { title } = spend;

  // The chain's own view of the title decides whether the action may start at all.
  if (!spend.startsFrom.ok) add(spend.startsFrom.refusal);

  if (!tx.inputs.some((input) => sameRef(input, title.ref))) add("wrong_title_input");
  commonChecks(
    tx,
    spend,
    (input) => sameRef(input, title.ref),
    add,
    VALIDITY_LIMIT_MS[spend.validityLimit ?? "default"],
  );

  // Outputs: the title back at its own address, and the fee sponsor's change.
  const titleOutputs = tx.outputs.filter((output) => output.address === title.address);
  if (titleOutputs.length !== 1) add("title_output_count");
  for (const output of titleOutputs) {
    if (output.assets.size !== 1 || output.assets.get(spend.titleUnit) !== 1n) add("title_output_assets");
    if (output.lovelace < title.lovelace) add("title_output_ada");
    if (output.hasScriptRef) add("title_output_script_ref");
    if (output.inlineDatum === undefined) add("title_output_no_datum");
    else if (output.inlineDatum !== spend.expectedDatum) {
      if (spend.explainDatum) spend.explainDatum(output.inlineDatum, add);
      else add("datum_bytes_differ");
    }
  }
  for (const output of tx.outputs) {
    if (output.address === title.address) continue;
    if (output.address !== spend.feeSponsorAddress || !onlyAda(output)) add("extra_payment_output");
  }

  // The redeemer: the expected action, on the title input and on nothing else.
  const titleIndex = tx.inputs.findIndex((input) => sameRef(input, title.ref));
  const [redeemer] = tx.redeemers;
  if (
    tx.redeemers.length !== 1 ||
    redeemer === undefined ||
    redeemer.tag !== 0 ||
    redeemer.index !== titleIndex ||
    !(typeof spend.redeemer === "string" ? redeemer.data === spend.redeemer : spend.redeemer(redeemer.data))
  )
    add("wrong_redeemer");

  if (tx.mintPresent) add("mint_present");
  if (!signersMatch(tx, spend.requiredSigners)) add("wrong_required_signers");

  // Bounds that belong to the action: before a listing expires, not before a pledge may be enforced.
  if (spend.validBeforeMs !== undefined && tx.ttl !== undefined) {
    let boundMs: bigint | undefined;
    try {
      boundMs = slotToPosixMs(tx.ttl, spend.slotConfig);
    } catch {
      add("valid_past_expiry");
    }
    // The bound must lie strictly before the expiry, as the validator asks.
    if (boundMs !== undefined && boundMs >= spend.validBeforeMs) add("valid_past_expiry");
  }
  if (spend.validFromMs !== undefined) {
    let startMs: bigint | undefined;
    try {
      if (tx.validityStart !== undefined) startMs = slotToPosixMs(tx.validityStart, spend.slotConfig);
    } catch {
      startMs = undefined;
    }
    if (startMs === undefined || startMs < spend.validFromMs) add("starts_before_enforceable_after");
  }

  if (reasons.size > 0 || tx.ttl === undefined) return refused();
  return { ok: true, txHash: tx.txHash, ttlSlot: tx.ttl };
}

/** Checks an unsigned Pledge transaction against what the bank approved. */
export function checkPledgeTx(cborHex: string, expectation: PledgeExpectation): PolicyVerdict {
  const { title, pledge } = expectation;
  return checkTitleSpend(cborHex, {
    ...expectation,
    // Only an Active title can be pledged.
    startsFrom: { ok: title.datum.status.kind === "Active", refusal: "title_not_active" },
    expectedDatum: expectedPledgedDatum(title.datum, pledge),
    explainDatum: (found, add) => pledgeDatumReasons(found, title, pledge, add),
    redeemer: toCbor(encodeTitleAction({ kind: "Pledge", pledge })),
    // The holder, who agrees to the pledge, and this loan's one-time key.
    requiredSigners: [title.datum.holder, pledge.lender],
  });
}

export type TokenMove = SpendFacts & {
  /** The token: policy ID then asset name. */
  unit: string;
  /** Minted when positive, burnt when negative. Never zero. */
  quantity: bigint;
  /** Exactly these key hashes sign. */
  requiredSigners: readonly string[];
  /**
   * Mint: the address that receives exactly the minted tokens, with ADA and nothing else.
   * Burn: the address whose outputs the transaction spends beside the fee sponsor's; whatever
   * it gets back is ADA only.
   */
  address: string;
};

/**
 * Checks a transaction that mints or burns one token and touches no title: the tUSD-D mint of
 * the demo, and the burn of a repayment at a one-time address (#40).
 */
export function checkTokenMoveTx(cborHex: string, move: TokenMove): PolicyVerdict {
  const { reasons, add, refused } = collector();
  const tx = decodeOr(cborHex, add);
  if (tx === undefined) return refused();
  const burning = move.quantity < 0n;

  // A burn spends the outputs at its own address; they must hold exactly what is burnt.
  let spentTokens = 0n;
  const own = (input: OutRef) => {
    const utxo = move.resolved.get(refKey(input));
    return burning && utxo !== undefined && utxo.address === move.address;
  };
  for (const input of tx.inputs) {
    if (!own(input)) continue;
    const utxo = move.resolved.get(refKey(input));
    for (const [unit, quantity] of utxo?.assets ?? []) {
      if (unit === move.unit) spentTokens += quantity;
      else add("wrong_mint");
    }
  }
  commonChecks(tx, move, own, add);

  if (move.quantity === 0n || tx.mint.size !== 1 || tx.mint.get(move.unit) !== move.quantity)
    add("wrong_mint");
  if (burning && spentTokens !== -move.quantity) add("wrong_mint");

  // Tokens leave the transaction only to the expected address, whole; a burn leaves none at all.
  let received = 0n;
  for (const output of tx.outputs) {
    if (output.address === move.address) {
      for (const [unit, quantity] of output.assets) {
        if (unit === move.unit && !burning) received += quantity;
        else add("wrong_recipient_output");
      }
      if (output.hasScriptRef || output.inlineDatum !== undefined || output.hasDatumHash)
        add("wrong_recipient_output");
    } else if (output.address !== move.feeSponsorAddress || !onlyAda(output)) add("extra_payment_output");
  }
  if (!burning && received !== move.quantity) add("wrong_recipient_output");

  // One redeemer: the mint policy's. No script is spent.
  const [redeemer] = tx.redeemers;
  if (tx.redeemers.length !== 1 || redeemer === undefined || redeemer.tag !== 1 || redeemer.index !== 0)
    add("wrong_redeemer");
  if (!signersMatch(tx, move.requiredSigners)) add("wrong_required_signers");

  if (reasons.size > 0 || tx.ttl === undefined) return refused();
  return { ok: true, txHash: tx.txHash, ttlSlot: tx.ttl };
}
