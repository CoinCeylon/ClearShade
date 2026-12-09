import { paymentPartOf, testAddressBytes } from "../cardano/address";
import { bytesToHex, CborError, hexToBytes } from "../cardano/cbor";
import { plutusJson } from "../cardano/plutus-data";
import { preprodSlotStart } from "../cardano/slots";
import { BODY, decodeTransaction, type TxBody, type TxInput, type TxOutput } from "../cardano/tx";
import { DatumError } from "../chain/plutus-json";
import { decodeTitleDatum, type TitleDatum } from "../chain/title-datum";

/*
 * The check a Buy transaction must pass before the importer's wallet is asked to sign it
 * (issue #47, DESIGN §3.2: the importer trusts Cardano and its own wallet, not the platform).
 *
 * The platform builds the transaction. This file reads the transaction's own bytes and compares
 * them with the listing as it stands on Cardano, which the caller reads without the platform. It
 * passes only a transaction that:
 *   - spends the listed title's output;
 *   - returns the title to the title contract with this wallet's key as its holder;
 *   - pays the lender's one-time key exactly the amount in the listing, and the seller exactly the
 *     rest, in tUSD-D, with no other token and little ADA beside it;
 *   - sends every other output to the wallet's own addresses;
 *   - mints and burns nothing, and has no certificate, withdrawal, vote or donation;
 *   - has a fee and a collateral below fixed limits, with the collateral's change coming back;
 *   - stops being valid before the listing expires.
 *
 * Whatever it cannot read, it refuses. What it does not know: which of the wallet's outputs the
 * transaction spends. It does not need to: every output is accounted for, so what leaves the
 * wallet is the two payments, the fee, and the ADA limits below.
 */

/** ADA limits, in lovelace. A real Buy stays far below each; a transaction above one is refused. */
export const MAX_FEE = 5_000_000n;
/** If a script fails, the collateral is taken instead of the fee. */
export const MAX_COLLATERAL = 10_000_000n;
/** The ADA that travels with a token payment, as every Cardano output must carry some. */
export const MAX_ADA_WITH_PAYMENT = 5_000_000n;
/** The ADA locked with the title in the contract. */
export const MAX_ADA_WITH_TITLE = 10_000_000n;

/** The parts of a transaction body a Buy may have. Any other part is refused. */
export const BUY_PARTS: readonly number[] = [
  BODY.inputs,
  BODY.outputs,
  BODY.fee,
  BODY.validUntil,
  BODY.auxiliaryDataHash,
  BODY.validFrom,
  BODY.scriptDataHash,
  BODY.collateral,
  BODY.requiredSigners,
  BODY.networkId,
  BODY.collateralReturn,
  BODY.totalCollateral,
  BODY.referenceInputs,
];

export type TxRefusal =
  /** The transaction's bytes could not be read in full. */
  | "unreadable"
  /** On Cardano the title is not offered for a payment in tUSD-D. */
  | "not-for-sale"
  /** On Cardano the title is offered to another key than this wallet's. */
  | "not-for-you"
  /** The offer on Cardano has run out. */
  | "listing-expired"
  /** The transaction does not spend the listed title. */
  | "title-not-spent"
  /** The transaction mints or burns tokens. */
  | "mints"
  /** A certificate, a withdrawal, a vote, a donation, or a part this check does not know. */
  | "unexpected-part"
  /** The transaction is for another network than the test network. */
  | "wrong-network"
  /** It has no end to its validity, or one at or after the listing's expiry. */
  | "validity"
  /** Its validity has already ended: a fresh one is needed. */
  | "tx-expired"
  /** The title does not come back to the contract with this wallet's key as holder. */
  | "title-output"
  /** The payment to the lender's one-time key is not the amount in the listing. */
  | "lender-payment"
  /** The payment to the seller is not the price less the lender's amount. */
  | "seller-payment"
  /** An output goes to an address that is none of the wallet's. */
  | "stray-output"
  | "fee-too-high"
  /** The collateral is not stated, is above the limit, or its change does not come back. */
  | "collateral"
  /* A surrender (check-surrender-tx.ts). */
  /** On Cardano the title is held by another key than this wallet's. */
  | "not-yours"
  /** On Cardano the title is pledged or listed: only a free title can be surrendered. */
  | "not-free"
  /** The transaction does not burn exactly this title's token, and nothing else. */
  | "not-burned"
  /** The transaction spends an output of this wallet, or puts one up as collateral. */
  | "spends-wallet"
  /** An output would still hold a token of the title contract. */
  | "title-kept";

export class TxCheckError extends Error {
  override name = "TxCheckError";
  constructor(readonly code: TxRefusal) {
    super(code);
  }
}

export function refuse(code: TxRefusal): never {
  throw new TxCheckError(code);
}

/** What the caller knows without the platform: the title as Cardano has it, and the wallet. */
export type BuyExpectation = {
  /** The title contract of this deployment. */
  title: { policyId: string; address: string };
  /** tUSD-D of this deployment. */
  deposit: { policyId: string; assetName: string };
  titleId: string;
  /** The one output that holds the title token now. */
  utxo: TxInput;
  /** That output's datum. */
  datum: TitleDatum;
  /** The wallet's payment key hash. */
  buyerKeyHash: string;
  /** The wallet's addresses, in Bech32: change comes back to one of these. */
  ownAddresses: readonly string[];
  /** Milliseconds since 1970. */
  now: number;
};

/** What a transaction that passed will do. Every figure is read from the transaction itself. */
export type BuySummary = {
  /** tUSD-D base units. */
  price: bigint;
  lenderAmount: bigint;
  sellerAmount: bigint;
  /** The lender's one-time key hash, or null when the title is not pledged. */
  lender: string | null;
  /** The seller's key hash. */
  seller: string;
  /** Lovelace. */
  fee: bigint;
  /** Lovelace taken instead of the fee if a script fails on Cardano. */
  totalCollateral: bigint;
  /** Lovelace that travels with the two payments and stays with their receivers. */
  adaWithPayments: bigint;
  /** Lovelace locked with the title in the contract. */
  adaWithTitle: bigint;
  /** When the transaction stops being valid, and when the listing expires: milliseconds since 1970. */
  validUntil: number;
  expiresAt: number;
};

/** A transaction that passed its check. Only such a transaction is handed to the wallet. */
export type CheckedTx<Summary> = { readonly unsignedTx: string; readonly summary: Summary };

/** What the listing on Cardano asks for, or a refusal if the title is not offered to this wallet. */
export function listedTerms(datum: TitleDatum, buyerKeyHash: string, now: number) {
  const { status } = datum;
  if (status.kind !== "Listed" || status.terms.settlement.kind !== "AtomicSwap")
    return refuse("not-for-sale");
  const { terms, pledge } = status;
  const { price, lenderAmount } = status.terms.settlement;
  // The contract refuses a listing that breaks these. A datum that does is not one to pay against.
  if (
    !(price > 0) ||
    lenderAmount < 0 ||
    lenderAmount > price ||
    (lenderAmount > 0 && pledge === null) ||
    pledge?.lender === datum.holder
  )
    return refuse("not-for-sale");
  if (terms.buyer !== buyerKeyHash) return refuse("not-for-you");
  if (!(terms.expiresAt > now)) return refuse("listing-expired");
  return {
    price: BigInt(price),
    lenderAmount: BigInt(lenderAmount),
    sellerAmount: BigInt(price - lenderAmount),
    lender: pledge?.lender ?? null,
    seller: datum.holder,
    expiresAt: terms.expiresAt,
  };
}

export function readBody(unsignedTx: string): TxBody {
  try {
    return decodeTransaction(unsignedTx);
  } catch (error) {
    if (error instanceof CborError) return refuse("unreadable");
    throw error;
  }
}

export const addressHex = (address: string): string | undefined => {
  const bytes = testAddressBytes(address);
  return bytes ? bytesToHex(bytes) : undefined;
};

/**
 * What every transaction the importer signs must get right, whatever it is for: it has only parts
 * its kind may have, it is for the test network, and its validity ends, and has not ended yet.
 * Returns when it ends, in milliseconds since 1970.
 */
export function checkFrame(body: TxBody, allowed: readonly number[], now: number): number {
  if (body.parts.some((part) => !allowed.includes(part))) refuse("unexpected-part");
  if (body.networkId !== undefined && body.networkId !== 0) refuse("wrong-network");

  const validUntil = body.validUntil === undefined ? undefined : preprodSlotStart(body.validUntil);
  if (validUntil === undefined) return refuse("validity");
  if (validUntil <= now) refuse("tx-expired");
  return validUntil;
}

/** What a transaction the wallet pays for may cost it: the fee, and the collateral if a script fails. */
function checkCosts(body: TxBody, own: ReadonlySet<string>): bigint {
  if (body.fee > MAX_FEE) refuse("fee-too-high");
  // Without a stated total, a failing script would take every collateral input whole.
  const { totalCollateral, collateralReturn } = body;
  if (
    totalCollateral === undefined ||
    totalCollateral > MAX_COLLATERAL ||
    collateralReturn === undefined ||
    !own.has(collateralReturn.address) ||
    collateralReturn.scriptRef
  )
    return refuse("collateral");
  return totalCollateral;
}

/** Exactly this much of this one token, and no other token. */
const holdsOnly = (output: TxOutput, policyId: string, assetName: string, quantity: bigint): boolean =>
  output.assets.length === 1 &&
  output.assets[0]?.policyId === policyId &&
  output.assets[0].assetName === assetName &&
  output.assets[0].quantity === quantity;

/** The one output among `outputs` that is a payment of exactly `amount` tUSD-D, or undefined. */
function payment(
  outputs: TxOutput[],
  amount: bigint,
  deposit: BuyExpectation["deposit"],
): TxOutput | undefined {
  // Nothing is owed: there must be no output. Something is owed: exactly one, exactly right.
  if (amount === 0n || outputs.length !== 1) return undefined;
  const [output] = outputs;
  return output &&
    holdsOnly(output, deposit.policyId, deposit.assetName, amount) &&
    output.lovelace <= MAX_ADA_WITH_PAYMENT &&
    !output.scriptRef
    ? output
    : undefined;
}

/**
 * Checks an unsigned Buy transaction against the listing on Cardano. Returns what it will do, or
 * throws a `TxCheckError` saying why it must not be signed.
 */
export function checkBuyTx(unsignedTx: string, expected: BuyExpectation): CheckedTx<BuySummary> {
  const { title, deposit, titleId, utxo, datum, buyerKeyHash, now } = expected;
  const terms = listedTerms(datum, buyerKeyHash, now);
  const body = readBody(unsignedTx);

  if (body.parts.includes(BODY.mint)) refuse("mints");
  const own = new Set(expected.ownAddresses.flatMap((address) => addressHex(address) ?? []));
  const validUntil = checkFrame(body, BUY_PARTS, now);
  const totalCollateral = checkCosts(body, own);
  // The contract wants the transaction to end before the listing does.
  if (validUntil >= terms.expiresAt) refuse("validity");

  if (!body.inputs.some((input) => input.txHash === utxo.txHash && input.index === utxo.index))
    refuse("title-not-spent");

  const titleAddress = addressHex(title.address);
  const toTitle: TxOutput[] = [];
  const toLender: TxOutput[] = [];
  const toSeller: TxOutput[] = [];
  for (const output of body.outputs) {
    if (output.address === titleAddress) toTitle.push(output);
    else if (own.has(output.address)) {
      // The wallet's own: change. A script stored in it would only lock ADA beside it.
      if (output.scriptRef) refuse("stray-output");
    } else {
      const to = paymentPartOf(hexToBytes(output.address));
      if (to?.kind === "key" && to.network === 0 && to.hash === terms.lender) toLender.push(output);
      else if (to?.kind === "key" && to.network === 0 && to.hash === terms.seller) toSeller.push(output);
      else refuse("stray-output");
    }
  }

  // The title: back in the contract, alone with a little ADA, and held by this wallet's key.
  const [titleOutput] = toTitle;
  if (
    toTitle.length !== 1 ||
    titleOutput === undefined ||
    !holdsOnly(titleOutput, title.policyId, titleId, 1n) ||
    titleOutput.lovelace > MAX_ADA_WITH_TITLE ||
    titleOutput.scriptRef ||
    titleOutput.datum.kind !== "inline"
  )
    return refuse("title-output");
  let next: TitleDatum;
  try {
    next = decodeTitleDatum(plutusJson(titleOutput.datum.data));
  } catch (error) {
    if (error instanceof DatumError) return refuse("title-output");
    throw error;
  }
  if (
    next.holder !== buyerKeyHash ||
    next.status.kind !== "Active" ||
    next.carrier !== datum.carrier ||
    next.blCommitment !== datum.blCommitment ||
    next.docCommitment !== datum.docCommitment
  )
    refuse("title-output");

  const lenderOutput = payment(toLender, terms.lenderAmount, deposit);
  if (terms.lenderAmount === 0n ? toLender.length !== 0 : lenderOutput === undefined)
    refuse("lender-payment");
  const sellerOutput = payment(toSeller, terms.sellerAmount, deposit);
  if (terms.sellerAmount === 0n ? toSeller.length !== 0 : sellerOutput === undefined)
    refuse("seller-payment");

  return {
    unsignedTx,
    summary: {
      price: terms.price,
      lenderAmount: terms.lenderAmount,
      sellerAmount: terms.sellerAmount,
      lender: terms.lender,
      seller: terms.seller,
      fee: body.fee,
      totalCollateral,
      adaWithPayments: (lenderOutput?.lovelace ?? 0n) + (sellerOutput?.lovelace ?? 0n),
      adaWithTitle: titleOutput.lovelace,
      validUntil,
      expiresAt: terms.expiresAt,
    },
  };
}
