import { docCommitment, fromHex, hex } from "@clearshade/shared";

import { hashPdf, PdfError, type PdfFailure } from "../pdf";

/*
 * Checks a PDF against a title's on-chain document commitment, entirely in the browser:
 *
 *   doc_commitment = blake2b_256(doc_salt || sha256(PDF))        (DESIGN §5.4)
 *
 * The file is read into memory and hashed here. Nothing in this module makes a network request,
 * and the file, its hash and the salt are sent nowhere.
 */

/** Larger than any bill of lading the platform accepts; a guard against hashing a huge file by mistake. */
export const MAX_PDF_BYTES = 25 * 1024 * 1024;

/** The document salt travels with the bill, in its QR code: 32 bytes, written as 64 hexadecimal characters. */
const DOC_SALT = /^[0-9a-f]{64}$/;

/** A typed, pasted or scanned document salt in its one spelling, or null when it is not one. */
export function normaliseDocSalt(input: string): string | null {
  const salt = input.trim().toLowerCase();
  return DOC_SALT.test(salt) ? salt : null;
}

/** Why a file could not be checked. The reading and hashing are shared with the carrier's issue form. */
export { PdfError as PdfCheckError };
export type PdfCheckFailure = PdfFailure;

export type PdfCheckResult = { matches: boolean; /** The file's SHA-256, in hexadecimal. */ sha256: string };

export async function checkPdf(
  file: Blob,
  docSaltHex: string,
  docCommitmentHex: string,
): Promise<PdfCheckResult> {
  const salt = normaliseDocSalt(docSaltHex);
  if (!salt) throw new TypeError("checkPdf needs a 64-character hexadecimal document salt");
  const { digest, sha256 } = await hashPdf(file, MAX_PDF_BYTES);
  return {
    sha256,
    matches: hex(docCommitment(fromHex(salt), digest)) === docCommitmentHex.toLowerCase(),
  };
}
