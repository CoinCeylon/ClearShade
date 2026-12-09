import { hex, sha256 } from "@clearshade/shared";

/*
 * Reads a PDF the user chose and hashes it, entirely in the browser. Nothing here makes a network
 * request. Used by the verify page's document check and by the carrier's issue form, which shows
 * the hash before the file is sent.
 */

export type PdfFailure = "too-large" | "not-pdf" | "empty";

export class PdfError extends Error {
  override name = "PdfError";
  constructor(readonly reason: PdfFailure) {
    super(`the file cannot be used: ${reason}`);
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

export type PdfDigest = {
  /** The file's SHA-256. */ digest: Uint8Array;
  /** The same, in hexadecimal. */ sha256: string;
};

/** Refuses a file that is empty, larger than `maxBytes` or not a PDF; otherwise returns its SHA-256. */
export async function hashPdf(file: Blob, maxBytes: number): Promise<PdfDigest> {
  if (file.size > maxBytes) throw new PdfError("too-large");
  if (file.size === 0) throw new PdfError("empty");

  const pdf = new Uint8Array(await file.arrayBuffer());
  if (!hasPdfMarker(pdf)) throw new PdfError("not-pdf");

  const digest = await sha256Of(pdf);
  return { digest, sha256: hex(digest) };
}
