import { asConstr, bytes, constr, DatumError, int, option } from "./plutus-json";

/*
 * TEMPORARY decoder for the title datum (DESIGN §5.4), reading Koios's JSON form. When the
 * `packages/cardano` codecs (#24) run in the browser, decode `inline_datum.bytes` with those and
 * keep a test that both agree on the golden fixtures.
 *
 * Field order and constructor numbers are the on-chain format, fixed in
 * contracts/cardano/lib/clearshade/types.ak.
 */

const KEY_HASH = 28;
const HASH = 32;

export type Pledge = {
  /** A one-time key for this loan. It is not the bank's known key and cannot be linked to it. */
  lender: string;
  claimCommitment: string;
  reportHash: string;
  /** POSIX milliseconds. */
  enforceableAfter: number;
};

export type Settlement =
  | { kind: "AtomicSwap"; price: number; lenderAmount: number }
  | { kind: "BankConfirmed"; buyerBank: string; termsHash: string };

export type SaleTerms = {
  buyer: string;
  /** POSIX milliseconds. */
  expiresAt: number;
  settlement: Settlement;
};

export type TitleStatus =
  | { kind: "Active" }
  | { kind: "Pledged"; pledge: Pledge }
  | { kind: "Listed"; pledge: Pledge | null; terms: SaleTerms };

export type TitleDatum = {
  version: number;
  carrier: string;
  blCommitment: string;
  docCommitment: string;
  holder: string;
  status: TitleStatus;
};

export function decodeTitleDatum(data: unknown): TitleDatum {
  const fields = constr(data, 0, 6);
  const version = int(fields[0]);
  if (version !== 1) throw new DatumError(`unknown title version ${version}`);
  return {
    version,
    carrier: bytes(fields[1], KEY_HASH),
    blCommitment: bytes(fields[2], HASH),
    docCommitment: bytes(fields[3], HASH),
    holder: bytes(fields[4], KEY_HASH),
    status: decodeStatus(fields[5]),
  };
}

function decodeStatus(data: unknown): TitleStatus {
  const status = asConstr(data);
  if (status.constructor === 0) {
    constr(data, 0, 0);
    return { kind: "Active" };
  }
  if (status.constructor === 1) return { kind: "Pledged", pledge: decodePledge(constr(data, 1, 1)[0]) };
  if (status.constructor === 2) {
    const fields = constr(data, 2, 2);
    return { kind: "Listed", pledge: option(fields[0], decodePledge), terms: decodeSaleTerms(fields[1]) };
  }
  throw new DatumError(`unknown TitleStatus ${status.constructor}`);
}

function decodePledge(data: unknown): Pledge {
  const fields = constr(data, 0, 4);
  return {
    lender: bytes(fields[0], KEY_HASH),
    claimCommitment: bytes(fields[1], HASH),
    reportHash: bytes(fields[2], HASH),
    enforceableAfter: int(fields[3]),
  };
}

function decodeSaleTerms(data: unknown): SaleTerms {
  const fields = constr(data, 0, 3);
  return {
    buyer: bytes(fields[0], KEY_HASH),
    expiresAt: int(fields[1]),
    settlement: decodeSettlement(fields[2]),
  };
}

function decodeSettlement(data: unknown): Settlement {
  const settlement = asConstr(data);
  if (settlement.constructor === 0) {
    const fields = constr(data, 0, 2);
    return { kind: "AtomicSwap", price: int(fields[0]), lenderAmount: int(fields[1]) };
  }
  if (settlement.constructor === 1) {
    const fields = constr(data, 1, 2);
    return {
      kind: "BankConfirmed",
      buyerBank: bytes(fields[0], KEY_HASH),
      termsHash: bytes(fields[1], HASH),
    };
  }
  throw new DatumError(`unknown Settlement ${settlement.constructor}`);
}
