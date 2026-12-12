import { bytes, constr, DatumError, int, list, map } from "./plutus-json";

/*
 * TEMPORARY decoder for the registry datum (DESIGN §5.2), reading Koios's JSON form. Replaced by
 * the `packages/cardano` codecs when #24 lands.
 */

const KEY_HASH = 28;

export type Carrier = {
  /** The carrier's key hash. */
  key: string;
  /** The carrier code as stored, in hex. */
  codeHex: string;
  /** The code as text ("DEMO"), or null when the bytes are not plain printable characters. */
  code: string | null;
};

export type RegistryDatum = {
  version: number;
  carriers: Carrier[];
  banks: string[];
  admins: string[];
  /** Admin signatures needed to change the registry. */
  threshold: number;
};

/** Printable ASCII only: a code is shown on the page, so control characters are never passed through. */
function asciiText(hex: string): string | null {
  if (hex.length === 0) return null;
  let text = "";
  for (let i = 0; i < hex.length; i += 2) {
    const code = Number.parseInt(hex.slice(i, i + 2), 16);
    if (code < 0x20 || code > 0x7e) return null;
    text += String.fromCharCode(code);
  }
  return text;
}

export function decodeRegistryDatum(data: unknown): RegistryDatum {
  const fields = constr(data, 0, 5);
  const version = int(fields[0]);
  // The version counts the registry's revisions: each update raises it, so any whole number from 1 is
  // valid (the same rule as the registry codec in packages/cardano).
  if (version < 1) throw new DatumError(`registry version ${version} is below 1`);
  // `Pairs` in Aiken is a Plutus map.
  const carriers = map(fields[1]).map(({ key, value }) => {
    const codeHex = bytes(value);
    return { key: bytes(key, KEY_HASH), codeHex, code: asciiText(codeHex) };
  });
  const admins = list(fields[3]).map((admin) => bytes(admin, KEY_HASH));
  const threshold = int(fields[4]);
  if (threshold < 1 || threshold > admins.length)
    throw new DatumError("threshold is outside the number of admins");
  return {
    version,
    carriers,
    banks: list(fields[2]).map((bank) => bytes(bank, KEY_HASH)),
    admins,
    threshold,
  };
}

/** How to write a carrier's code: the text if it is plain, otherwise the raw bytes. */
export function carrierLabel(carrier: Carrier): string {
  return carrier.code ?? `0x${carrier.codeHex}`;
}
