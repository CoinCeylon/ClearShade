import {
  at,
  bigInteger,
  constr,
  DatumDecodeError,
  DatumEncodeError,
  decodeAs,
  encodeAs,
  expectFields,
  optionOf,
  readConstr,
  readInt,
  readOption,
  readSizedBytes,
  readVariant,
  sizedBytes,
  type PlutusJson,
} from "../plutus-json.js";
import type { Pledge, SaleTerms, Settlement, TitleDatum, TitleStatus } from "../types.js";
import { HASH_BYTES, KEY_HASH_BYTES } from "./sizes.js";

/*
 * The title datum (DESIGN §5.4), as contracts/cardano/lib/clearshade/types.ak has it:
 *
 *   TitleDatum   Constr 0 [version, carrier, bl_commitment, doc_commitment, holder, status]
 *   TitleStatus  Active = Constr 0 [] | Pledged = Constr 1 [pledge] | Listed = Constr 2 [Option<pledge>, terms]
 *   Pledge       Constr 0 [lender, claim_commitment, report_hash, enforceable_after]
 *   SaleTerms    Constr 0 [buyer, expires_at, settlement]
 *   Settlement   AtomicSwap = Constr 0 [price, lender_amount] | BankConfirmed = Constr 1 [buyer_bank, terms_hash]
 *
 * The codecs check the form only: constructor, number of fields, byte lengths, integers. Whether
 * a price is positive or a listing has expired is for the validator and the builders to decide.
 * Paths in errors use the Aiken field names.
 */

/** The only version of the title datum. */
export const TITLE_DATUM_VERSION = 1n;

// --- Pledge -----------------------------------------------------------------------------------

export function writePledge(pledge: Pledge, path: string): PlutusJson {
  return constr(0, [
    sizedBytes(pledge.lender, KEY_HASH_BYTES, at(path, "lender")),
    sizedBytes(pledge.claimCommitment, HASH_BYTES, at(path, "claim_commitment")),
    sizedBytes(pledge.reportHash, HASH_BYTES, at(path, "report_hash")),
    bigInteger(pledge.enforceableAfter, at(path, "enforceable_after")),
  ]);
}

export function readPledge(data: unknown, path: string): Pledge {
  const [lender, claimCommitment, reportHash, enforceableAfter] = readConstr(data, 0, 4, path);
  return {
    lender: readSizedBytes(lender, KEY_HASH_BYTES, at(path, "lender")),
    claimCommitment: readSizedBytes(claimCommitment, HASH_BYTES, at(path, "claim_commitment")),
    reportHash: readSizedBytes(reportHash, HASH_BYTES, at(path, "report_hash")),
    enforceableAfter: readInt(enforceableAfter, at(path, "enforceable_after")),
  };
}

export const encodePledge = (pledge: Pledge): PlutusJson => writePledge(pledge, "");
export const decodePledge = (data: unknown): Pledge => decodeAs("Pledge", data, readPledge);

// --- Settlement and SaleTerms -----------------------------------------------------------------

export function writeSettlement(settlement: Settlement, path: string): PlutusJson {
  switch (settlement.kind) {
    case "AtomicSwap":
      return constr(0, [
        bigInteger(settlement.price, at(path, "price")),
        bigInteger(settlement.lenderAmount, at(path, "lender_amount")),
      ]);
    case "BankConfirmed":
      return constr(1, [
        sizedBytes(settlement.buyerBank, KEY_HASH_BYTES, at(path, "buyer_bank")),
        sizedBytes(settlement.termsHash, HASH_BYTES, at(path, "terms_hash")),
      ]);
    default:
      throw new DatumEncodeError(path, "expected a settlement of kind AtomicSwap or BankConfirmed");
  }
}

export function readSettlement(data: unknown, path: string): Settlement {
  const { index, fields } = readVariant(data, path);
  switch (index) {
    case 0: {
      const [price, lenderAmount] = expectFields(fields, 2, path);
      return {
        kind: "AtomicSwap",
        price: readInt(price, at(path, "price")),
        lenderAmount: readInt(lenderAmount, at(path, "lender_amount")),
      };
    }
    case 1: {
      const [buyerBank, termsHash] = expectFields(fields, 2, path);
      return {
        kind: "BankConfirmed",
        buyerBank: readSizedBytes(buyerBank, KEY_HASH_BYTES, at(path, "buyer_bank")),
        termsHash: readSizedBytes(termsHash, HASH_BYTES, at(path, "terms_hash")),
      };
    }
    default:
      throw new DatumDecodeError(
        path,
        `expected constructor 0 (AtomicSwap) or 1 (BankConfirmed), got ${index}`,
      );
  }
}

export const encodeSettlement = (settlement: Settlement): PlutusJson =>
  encodeAs("Settlement", (path) => writeSettlement(settlement, path));
export const decodeSettlement = (data: unknown): Settlement => decodeAs("Settlement", data, readSettlement);

export function writeSaleTerms(terms: SaleTerms, path: string): PlutusJson {
  return constr(0, [
    sizedBytes(terms.buyer, KEY_HASH_BYTES, at(path, "buyer")),
    bigInteger(terms.expiresAt, at(path, "expires_at")),
    writeSettlement(terms.settlement, at(path, "settlement")),
  ]);
}

export function readSaleTerms(data: unknown, path: string): SaleTerms {
  const [buyer, expiresAt, settlement] = readConstr(data, 0, 3, path);
  return {
    buyer: readSizedBytes(buyer, KEY_HASH_BYTES, at(path, "buyer")),
    expiresAt: readInt(expiresAt, at(path, "expires_at")),
    settlement: readSettlement(settlement, at(path, "settlement")),
  };
}

export const encodeSaleTerms = (terms: SaleTerms): PlutusJson => writeSaleTerms(terms, "");
export const decodeSaleTerms = (data: unknown): SaleTerms => decodeAs("SaleTerms", data, readSaleTerms);

// --- TitleStatus ------------------------------------------------------------------------------

export function writeTitleStatus(status: TitleStatus, path: string): PlutusJson {
  switch (status.kind) {
    case "Active":
      return constr(0);
    case "Pledged":
      return constr(1, [writePledge(status.pledge, at(path, "pledge"))]);
    case "Listed":
      return constr(2, [
        optionOf(status.pledge === null ? null : writePledge(status.pledge, at(path, "pledge"))),
        writeSaleTerms(status.terms, at(path, "terms")),
      ]);
    default:
      throw new DatumEncodeError(path, "expected a status of kind Active, Pledged or Listed");
  }
}

export function readTitleStatus(data: unknown, path: string): TitleStatus {
  const { index, fields } = readVariant(data, path);
  switch (index) {
    case 0:
      expectFields(fields, 0, path);
      return { kind: "Active" };
    case 1: {
      const [pledge] = expectFields(fields, 1, path);
      return { kind: "Pledged", pledge: readPledge(pledge, at(path, "pledge")) };
    }
    case 2: {
      const [pledge, terms] = expectFields(fields, 2, path);
      return {
        kind: "Listed",
        pledge: readOption(pledge, at(path, "pledge"), readPledge),
        terms: readSaleTerms(terms, at(path, "terms")),
      };
    }
    default:
      throw new DatumDecodeError(
        path,
        `expected constructor 0 (Active), 1 (Pledged) or 2 (Listed), got ${index}`,
      );
  }
}

export const encodeTitleStatus = (status: TitleStatus): PlutusJson =>
  encodeAs("TitleStatus", (path) => writeTitleStatus(status, path));
export const decodeTitleStatus = (data: unknown): TitleStatus =>
  decodeAs("TitleStatus", data, readTitleStatus);

// --- TitleDatum -------------------------------------------------------------------------------

/** The on-chain form of a title datum. Refuses a value the title validator could never hold. */
export function encodeTitleDatum(datum: TitleDatum): PlutusJson {
  if (datum.version !== TITLE_DATUM_VERSION)
    throw new DatumEncodeError("version", `expected ${TITLE_DATUM_VERSION}, got ${String(datum.version)}`);
  return constr(0, [
    bigInteger(datum.version, "version"),
    sizedBytes(datum.carrier, KEY_HASH_BYTES, "carrier"),
    sizedBytes(datum.blCommitment, HASH_BYTES, "bl_commitment"),
    sizedBytes(datum.docCommitment, HASH_BYTES, "doc_commitment"),
    sizedBytes(datum.holder, KEY_HASH_BYTES, "holder"),
    writeTitleStatus(datum.status, "status"),
  ]);
}

function readTitleDatum(data: unknown, path: string): TitleDatum {
  const [versionField, carrier, blCommitment, docCommitment, holder, status] = readConstr(data, 0, 6, path);
  const version = readInt(versionField, at(path, "version"));
  if (version !== TITLE_DATUM_VERSION)
    throw new DatumDecodeError(at(path, "version"), `expected ${TITLE_DATUM_VERSION}, got ${version}`);
  return {
    version,
    carrier: readSizedBytes(carrier, KEY_HASH_BYTES, at(path, "carrier")),
    blCommitment: readSizedBytes(blCommitment, HASH_BYTES, at(path, "bl_commitment")),
    docCommitment: readSizedBytes(docCommitment, HASH_BYTES, at(path, "doc_commitment")),
    holder: readSizedBytes(holder, KEY_HASH_BYTES, at(path, "holder")),
    status: readTitleStatus(status, at(path, "status")),
  };
}

/**
 * Reads a title datum, strictly. Throws `DatumDecodeError` naming the field, for example
 * `status.pledge.claim_commitment: expected 32 bytes, got 31`.
 */
export const decodeTitleDatum = (data: unknown): TitleDatum => decodeAs("TitleDatum", data, readTitleDatum);
