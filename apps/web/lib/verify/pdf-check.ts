import { docCommitment, fromHex, hex, sha256 } from "@clearshade/shared";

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

export type PdfCheckFailure = "too-large" | "not-pdf" | "empty";

export class PdfCheckError extends Error {
  override name = "PdfCheckError";
  constructor(readonly reason: PdfCheckFailure) {
    super(`the file cannot be checked: ${reason}`);
  }
}

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

/** PDF readers accept the marker anywhere in the first 1024 bytes, so this does too. */
function hasPdfMarker(bytes: Uint8Array): boolean {
  const last = Math.min(bytes.length, 1024) - PDF_MAGIC.length;
  for (let start = 0; start <= last; start++) {
    if (PDF_MAGIC.every((byte, offset) => bytes[start + offset] === byte)) return true;
  }
  return false;
}

async function sha256Of(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  // The browser's own hashing is used when it is offered. It is not offered on a plain http page
  // that is not localhost, so the shared pure-JavaScript hash is the fallback; both give the same answer.
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle) return new Uint8Array(await subtle.digest("SHA-256", bytes));
  return sha256(bytes);
}

export type PdfCheckResult = { matches: boolean; /** The file's SHA-256, in hexadecimal. */ sha256: string };

export async function checkPdf(
  file: Blob,
  docSaltHex: string,
  docCommitmentHex: string,
): Promise<PdfCheckResult> {
  const salt = normaliseDocSalt(docSaltHex);
  if (!salt) throw new TypeError("checkPdf needs a 64-character hexadecimal document salt");
  if (file.size > MAX_PDF_BYTES) throw new PdfCheckError("too-large");
  if (file.size === 0) throw new PdfCheckError("empty");

  const pdf = new Uint8Array(await file.arrayBuffer());
  if (!hasPdfMarker(pdf)) throw new PdfCheckError("not-pdf");

  const digest = await sha256Of(pdf);
  return {
    sha256: hex(digest),
    matches: hex(docCommitment(fromHex(salt), digest)) === docCommitmentHex.toLowerCase(),
  };
}
