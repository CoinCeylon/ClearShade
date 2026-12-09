import { describe, expect, it } from "vitest";

import {
  blCommitment,
  canonicalJson,
  claimCommitment,
  docCommitment,
  docCommitmentFromPdf,
  fromHex,
  hex,
  normaliseBlNumber,
  sha256,
  shipmentKey,
  termsHash,
  utf8,
} from "../src/index.js";
import { vectors } from "./vectors.js";

const f = vectors.fixtures;
const e = vectors.expected;
const pepper = fromHex(f.pepper);
const blSalt = fromHex(f.blSalt);
const docSalt = fromHex(f.docSalt);
const nonce = fromHex(f.nonce);
const termsSalt = fromHex(f.termsSalt);
const pdf = utf8(f.pdfUtf8);

describe("shipment key", () => {
  it("shipment_key_matches_vectors", () => {
    expect(normaliseBlNumber(f.blNumber)).toBe(e.normalisedBlNumber);
    expect(hex(shipmentKey(pepper, f.carrierCode, f.blNumber))).toBe(e.shipmentKey);
  });

  it("gives one key for every presentation of the bill and any carrier-code case", () => {
    for (const variant of ["dem-123", "DEM.0123", "DEM123", "dem/000123"]) {
      expect(hex(shipmentKey(pepper, "demo", variant))).toBe(e.shipmentKey);
    }
  });

  it("shipment_key_rejects_bad_pepper_and_carrier_code", () => {
    expect(() => shipmentKey(new Uint8Array(31), "DEMO", f.blNumber)).toThrow(RangeError);
    expect(() => shipmentKey(new Uint8Array(33), "DEMO", f.blNumber)).toThrow(RangeError);
    expect(() => shipmentKey(pepper, "D", f.blNumber)).toThrow(RangeError);
    expect(() => shipmentKey(pepper, "DEMO-1", f.blNumber)).toThrow(RangeError);
    expect(() => shipmentKey(pepper, "ABCDEFGHIJK", f.blNumber)).toThrow(RangeError);
    expect(() => shipmentKey(pepper, "DEMO", "ABC#1")).toThrow();
  });
});

describe("commitments", () => {
  it("commitments_match_vectors", () => {
    expect(hex(blCommitment(blSalt, f.blNumber))).toBe(e.blCommitment);
    expect(hex(sha256(pdf))).toBe(e.pdfSha256);
    expect(hex(docCommitment(docSalt, fromHex(e.pdfSha256)))).toBe(e.docCommitment);
    expect(hex(docCommitmentFromPdf(docSalt, pdf))).toBe(e.docCommitment);
    expect(hex(claimCommitment(fromHex(e.shipmentKey), nonce))).toBe(e.claimCommitment);
    expect(canonicalJson(f.modeATerms)).toBe(e.termsCanonicalJson);
    expect(hex(termsHash(termsSalt, f.modeATerms))).toBe(e.termsHash);
  });

  it("commitments_reject_wrong_lengths", () => {
    const short = new Uint8Array(31);
    expect(() => blCommitment(short, f.blNumber)).toThrow(RangeError);
    expect(() => docCommitment(short, fromHex(e.pdfSha256))).toThrow(RangeError);
    expect(() => docCommitment(docSalt, short)).toThrow(RangeError);
    expect(() => claimCommitment(short, nonce)).toThrow(RangeError);
    expect(() => claimCommitment(pepper, short)).toThrow(RangeError);
    expect(() => termsHash(short, f.modeATerms)).toThrow(RangeError);
  });

  it("termsHash validates the Mode A terms", () => {
    expect(() => termsHash(termsSalt, { ...f.modeATerms, lender_amount: f.modeATerms.price + 1 })).toThrow();
    expect(() => termsHash(termsSalt, { ...f.modeATerms, extra: 1 } as never)).toThrow();
  });
});
