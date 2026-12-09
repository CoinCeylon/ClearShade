import { z } from "zod";

import { InvalidBlNumber, normaliseBlNumber } from "../normalise.js";

/** 32 bytes as lower-case hex (hashes, title IDs, salts). */
export const Hex32 = z.string().regex(/^[0-9a-f]{64}$/, "expected 32 bytes of lower-case hex");

/** Cardano verification-key hash: 28 bytes as lower-case hex. */
export const KeyHash = z.string().regex(/^[0-9a-f]{56}$/, "expected a 28-byte key hash in lower-case hex");

/** Title ID: the title token's asset name, blake2b-256 of the seed out-ref (DESIGN §5.4). */
export const TitleId = Hex32;

/** POSIX time in milliseconds. */
export const PosixMs = z.number().int().min(0);

/** UN/LOCODE without the space, for example LKCMB or DEHAM. */
export const UnLocode = z.string().regex(/^[A-Z]{2}[A-Z2-9]{3}$/, "expected a UN/LOCODE such as LKCMB");

/** ISO 4217 currency code. */
export const CurrencyCode = z.string().regex(/^[A-Z]{3}$/, "expected an ISO 4217 code such as USD");

/** Integer amount in minor or base units. */
export const Amount = z.number().int().min(0);

/** A bill of lading number that survives normalisation (DESIGN §6.1). */
export const BlNumber = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) => {
      try {
        normaliseBlNumber(value);
        return true;
      } catch (err) {
        if (err instanceof InvalidBlNumber) return false;
        throw err;
      }
    },
    { message: "bill of lading number has characters other than letters, digits and separators" },
  );

// ISO 6346 letter values: A=10, then skipping multiples of 11.
const LETTER_VALUES: Record<string, number> = Object.fromEntries(
  (() => {
    const pairs: [string, number][] = [];
    let v = 10;
    for (let c = 65; c <= 90; c++) {
      if (v % 11 === 0) v++;
      pairs.push([String.fromCharCode(c), v]);
      v++;
    }
    return pairs;
  })(),
);

/** ISO 6346 check digit of the first 10 characters (owner code, category, serial). */
export function containerCheckDigit(first10: string): number {
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = first10.charAt(i);
    const value = /\d/.test(ch) ? Number(ch) : (LETTER_VALUES[ch] ?? Number.NaN);
    sum += value * 2 ** i;
  }
  return (sum % 11) % 10;
}

/** ISO 6346 container number, for example CSQU3054383, with a valid check digit. */
export const ContainerNumber = z
  .string()
  .regex(/^[A-Z]{3}[UJZ]\d{7}$/, "expected an ISO 6346 container number such as CSQU3054383")
  .refine((value) => containerCheckDigit(value.slice(0, 10)) === Number(value.charAt(10)), {
    message: "container number check digit is wrong",
  });

/** A named party on a bill of lading. */
export const Party = z.strictObject({
  name: z.string().min(1).max(200),
  address: z.string().min(1).max(500).optional(),
});
