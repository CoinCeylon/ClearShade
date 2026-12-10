// @vitest-environment node
import vectors from "@clearshade/shared/test-vectors/v1.json";
import { afterEach, describe, expect, it, vi } from "vitest";

import { checkPdf, MAX_PDF_BYTES, normaliseDocSalt, PdfCheckError } from "@/lib/verify/pdf-check";

/*
 * The frozen vector shared with packages/shared (#6): a known PDF, document salt and commitment,
 * worked out independently of this code.
 */
const SALT = vectors.fixtures.docSalt;
const COMMITMENT = vectors.expected.docCommitment;
const pdf = (text = vectors.fixtures.pdfUtf8) => new Blob([text], { type: "application/pdf" });

afterEach(() => vi.unstubAllGlobals());

describe("checkPdf", () => {
  it("matches the PDF the commitment was made from", async () => {
    expect(await checkPdf(pdf(), SALT, COMMITMENT)).toEqual({
      matches: true,
      sha256: vectors.expected.pdfSha256,
    });
  });

  it("takes the salt and the commitment in either case", async () => {
    const result = await checkPdf(pdf(), ` ${SALT.toUpperCase()} `, COMMITMENT.toUpperCase());
    expect(result.matches).toBe(true);
  });

  it("does not match another PDF", async () => {
    const result = await checkPdf(pdf("%PDF-1.7\nA different document\n%%EOF\n"), SALT, COMMITMENT);
    expect(result.matches).toBe(false);
    expect(result.sha256).not.toBe(vectors.expected.pdfSha256);
  });

  it("does not match the right PDF with another title's salt", async () => {
    // The bill-number salt of the same vector: a real salt, but the wrong one.
    const result = await checkPdf(pdf(), vectors.fixtures.blSalt, COMMITMENT);
    expect(result).toEqual({ matches: false, sha256: vectors.expected.pdfSha256 });
  });

  it("gives the same answer without the browser's own hashing", async () => {
    // A page opened over plain http from another device has no crypto.subtle.
    vi.stubGlobal("crypto", {});
    expect(await checkPdf(pdf(), SALT, COMMITMENT)).toEqual({
      matches: true,
      sha256: vectors.expected.pdfSha256,
    });
  });

  it("refuses a file that is not a PDF", async () => {
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])]);
    await expect(checkPdf(png, SALT, COMMITMENT)).rejects.toMatchObject({ reason: "not-pdf" });
    await expect(checkPdf(new Blob(["PDF without the marker"]), SALT, COMMITMENT)).rejects.toBeInstanceOf(
      PdfCheckError,
    );
  });

  it("refuses an empty file and one that is too large, without reading it", async () => {
    await expect(checkPdf(new Blob([]), SALT, COMMITMENT)).rejects.toMatchObject({ reason: "empty" });
    const arrayBuffer = vi.fn();
    const huge = { size: MAX_PDF_BYTES + 1, arrayBuffer } as unknown as Blob;
    await expect(checkPdf(huge, SALT, COMMITMENT)).rejects.toMatchObject({ reason: "too-large" });
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("refuses a salt that is not 32 bytes of hex", async () => {
    await expect(checkPdf(pdf(), "BL-2026-0412", COMMITMENT)).rejects.toThrow(TypeError);
    await expect(checkPdf(pdf(), SALT.slice(2), COMMITMENT)).rejects.toThrow(TypeError);
  });

  it("makes no network request, whatever the outcome", async () => {
    const fetchStub = vi.fn(() => Promise.reject(new Error("the check must not use the network")));
    vi.stubGlobal("fetch", fetchStub);
    await checkPdf(pdf(), SALT, COMMITMENT);
    await checkPdf(pdf("%PDF-1.4 other"), SALT, COMMITMENT);
    await checkPdf(new Blob(["not a pdf"]), SALT, COMMITMENT).catch(() => undefined);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe("normaliseDocSalt", () => {
  it("accepts 64 hexadecimal characters in one spelling, and nothing else", () => {
    expect(normaliseDocSalt(` ${SALT.toUpperCase()}\n`)).toBe(SALT);
    for (const wrong of ["", "BL-2026-0412", SALT.slice(1), `${SALT}00`, SALT.replace("4", "g")])
      expect(normaliseDocSalt(wrong)).toBeNull();
  });
});
