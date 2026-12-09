// @vitest-environment node
import { describe, expect, it } from "vitest";

import { DatumError } from "@/lib/chain/plutus-json";
import { decodeTitleDatum } from "@/lib/chain/title-datum";

import * as f from "./chain-fixtures";

const pledge = {
  lender: f.LENDER,
  claimCommitment: f.CLAIM_COMMITMENT,
  reportHash: f.REPORT_HASH,
  enforceableAfter: f.ENFORCEABLE_AFTER,
};

describe("decodeTitleDatum", () => {
  it("reads an active title", () => {
    expect(decodeTitleDatum(f.titleData(f.STATUS.active))).toEqual({
      version: 1,
      carrier: f.CARRIER,
      blCommitment: f.BL_COMMITMENT,
      docCommitment: f.DOC_COMMITMENT,
      holder: f.EXPORTER,
      status: { kind: "Active" },
    });
  });

  it("reads a pledged title", () => {
    expect(decodeTitleDatum(f.titleData(f.STATUS.pledged)).status).toEqual({ kind: "Pledged", pledge });
  });

  it("reads a title listed without a pledge, for an atomic swap", () => {
    expect(decodeTitleDatum(f.titleData(f.STATUS.listedSwap)).status).toEqual({
      kind: "Listed",
      pledge: null,
      terms: {
        buyer: f.IMPORTER,
        expiresAt: f.LISTING_EXPIRES_AT,
        settlement: { kind: "AtomicSwap", price: f.PRICE, lenderAmount: f.LENDER_AMOUNT },
      },
    });
  });

  it("reads a title listed while pledged, settled by the buyer's bank", () => {
    expect(decodeTitleDatum(f.titleData(f.STATUS.listedPledgedBank)).status).toEqual({
      kind: "Listed",
      pledge,
      terms: {
        buyer: f.IMPORTER,
        expiresAt: f.LISTING_EXPIRES_AT,
        settlement: { kind: "BankConfirmed", buyerBank: f.BANK_C, termsHash: f.TERMS_HASH },
      },
    });
  });

  it("writes upper-case hex in lower case, so keys compare equal", () => {
    const upper = f.constr(
      0,
      f.int(1),
      f.bytes(f.CARRIER.toUpperCase()),
      f.bytes(f.BL_COMMITMENT),
      f.bytes(f.DOC_COMMITMENT),
      f.bytes(f.EXPORTER),
      f.STATUS.active,
    );
    expect(decodeTitleDatum(upper).carrier).toBe(f.CARRIER);
  });

  const fields = (change: (fields: unknown[]) => unknown[]) => {
    const datum = f.titleData() as { constructor: number; fields: unknown[] };
    return { ...datum, fields: change([...datum.fields]) };
  };

  it.each<[string, unknown]>([
    ["a wrong outer constructor", { ...(f.titleData() as object), constructor: 1 }],
    ["too few fields", fields((all) => all.slice(0, 5))],
    ["too many fields", fields((all) => [...all, f.int(0)])],
    ["a 31-byte commitment", fields((all) => all.with(2, f.bytes(f.BL_COMMITMENT.slice(2))))],
    ["a 29-byte key hash", fields((all) => all.with(4, f.bytes(`${f.EXPORTER}00`)))],
    ["hex of odd length", fields((all) => all.with(1, f.bytes(f.CARRIER.slice(1))))],
    ["a version it does not know", fields((all) => all.with(0, f.int(2)))],
    ["an unknown status", f.titleData(f.constr(3))],
    ["an Active status with a field", f.titleData(f.constr(0, f.int(1)))],
    ["a Pledged status without its pledge", f.titleData(f.constr(1))],
    ["a pledge with a field missing", f.titleData(f.constr(1, f.constr(0, f.bytes(f.LENDER))))],
    [
      "an Option that is neither Some nor None",
      f.titleData(f.constr(2, f.constr(2), f.saleTerms(f.atomicSwap))),
    ],
    [
      "an unknown settlement",
      f.titleData(f.constr(2, f.constr(1), f.saleTerms(f.constr(2, f.int(1), f.int(1))))),
    ],
    ["a number where bytes belong", fields((all) => all.with(1, f.int(7)))],
    [
      "an amount too large to hold exactly",
      f.titleData(f.constr(2, f.constr(1), f.saleTerms(f.constr(0, f.int(2 ** 60), f.int(1))))),
    ],
    ["a fractional number", fields((all) => all.with(0, { int: 1.5 }))],
    ["no datum at all", null],
    ["a list", []],
    ["a bare string", "d87980"],
    ["an object with nothing in it", {}],
  ])("refuses %s", (_name, datum) => {
    expect(() => decodeTitleDatum(datum)).toThrow(DatumError);
  });
});
