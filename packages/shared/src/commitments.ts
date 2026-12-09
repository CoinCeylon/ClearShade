/** On-chain commitments (DESIGN §5.4, §7.1). Every salt, nonce and key is exactly 32 bytes. */
import { assertLength, utf8 } from "./bytes.js";
import { canonicalJson } from "./canonical-json.js";
import { blake2b256, sha256 } from "./hash.js";
import { normaliseBlNumber } from "./normalise.js";
import { ModeATerms } from "./schemas/listing.js";

/** bl_commitment = blake2b_256("clearshade:bl" || bl_salt || normalise(bl_number)). */
export function blCommitment(blSalt: Uint8Array, blNumber: string): Uint8Array {
  assertLength("blSalt", blSalt, 32);
  return blake2b256(utf8("clearshade:bl"), blSalt, utf8(normaliseBlNumber(blNumber)));
}

/** doc_commitment = blake2b_256(doc_salt || sha256(pdf)). Takes the PDF's SHA-256 so browsers can use SubtleCrypto. */
export function docCommitment(docSalt: Uint8Array, pdfSha256: Uint8Array): Uint8Array {
  assertLength("docSalt", docSalt, 32);
  assertLength("pdfSha256", pdfSha256, 32);
  return blake2b256(docSalt, pdfSha256);
}

/** doc_commitment from the PDF bytes. */
export function docCommitmentFromPdf(docSalt: Uint8Array, pdfBytes: Uint8Array): Uint8Array {
  return docCommitment(docSalt, sha256(pdfBytes));
}

/** claim_commitment = blake2b_256("clearshade:claim" || shipment_key || nonce). */
export function claimCommitment(key: Uint8Array, nonce: Uint8Array): Uint8Array {
  assertLength("key", key, 32);
  assertLength("nonce", nonce, 32);
  return blake2b256(utf8("clearshade:claim"), key, nonce);
}

/** terms_hash = blake2b_256(terms_salt || canonical_json(ModeATerms)). Validates the terms first. */
export function termsHash(termsSalt: Uint8Array, terms: ModeATerms): Uint8Array {
  assertLength("termsSalt", termsSalt, 32);
  return blake2b256(termsSalt, utf8(canonicalJson(ModeATerms.parse(terms))));
}
