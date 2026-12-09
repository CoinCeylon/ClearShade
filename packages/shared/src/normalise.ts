/**
 * Bill-of-lading number normalisation (DESIGN §6.1). Every party that derives a shipment key or a
 * bl_commitment must use exactly this function; a one-character difference means two keys for one shipment.
 */

export class InvalidBlNumber extends Error {
  override readonly name = "InvalidBlNumber";
  constructor(reason: string) {
    super(`Invalid bill of lading number: ${reason}`);
  }
}

// Whitespace, ASCII hyphen-minus, Unicode dashes U+2010..U+2015, minus sign U+2212, dot and slash.
const SEPARATORS = /[\s\-\u2010-\u2015\u2212./]/gu;
const ALLOWED = /^[A-Z0-9]+$/;
const TRAILING_DIGITS = /^(.*?)(\d+)$/;

/**
 * 1. NFKC, then upper case.
 * 2. Remove whitespace, dashes, dots and slashes.
 * 3. Letter O -> 0; I and L -> 1.
 * 4. Reject anything but A-Z and 0-9 (this also rejects look-alikes such as Cyrillic О), or an empty result.
 * 5. Strip leading zeros of the trailing digit run, keeping one 0 if it is all zeros.
 *
 * Idempotent: normaliseBlNumber(normaliseBlNumber(x)) === normaliseBlNumber(x).
 */
export function normaliseBlNumber(input: string): string {
  if (typeof input !== "string") throw new InvalidBlNumber("not a string");
  let s = input.normalize("NFKC").toUpperCase();
  s = s.replace(SEPARATORS, "");
  s = s.replace(/O/g, "0").replace(/[IL]/g, "1");
  if (s.length === 0) throw new InvalidBlNumber("empty after normalisation");
  if (!ALLOWED.test(s)) throw new InvalidBlNumber("only letters A-Z and digits 0-9 are allowed");
  const match = TRAILING_DIGITS.exec(s);
  if (!match) return s;
  const prefix = match[1] ?? "";
  const digits = (match[2] ?? "").replace(/^0+/, "");
  return prefix + (digits === "" ? "0" : digits);
}
