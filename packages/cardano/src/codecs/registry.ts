import { REGISTRY_ASSET_NAME } from "../assets.js";
import { bytesToHex, hexToBytes } from "../plutus-cbor.js";
import {
  at,
  atIndex,
  bytes,
  constr,
  DatumDecodeError,
  decodeAs,
  int,
  list,
  map,
  readBytes,
  readConstr,
  readList,
  readMap,
  readSizedBytes,
  readSmallInt,
  type PlutusJson,
} from "../plutus-json.js";
import type { RegistryCarrier, RegistryDatum } from "../types.js";
import { KEY_HASH_BYTES } from "./sizes.js";

/*
 * The registry datum (DESIGN §5.2), as `RegistryDatum` in contracts/cardano/lib/clearshade/types.ak:
 *
 *   Constr 0 [version: Int, carriers: Map<key hash, code>, banks: List<key hash>,
 *             admins: List<key hash>, threshold: Int]
 *
 * The decoder checks the form: constructor, five fields, 28-byte key hashes, a carrier code that
 * is text, and counters a number holds exactly. The rules the validator adds (threshold within
 * the admins, no duplicates) are `registryDatumProblems`, which the encoder applies.
 */

export type { RegistryCarrier, RegistryDatum };
export { REGISTRY_ASSET_NAME };

const KEY_HASH = /^[0-9a-f]{56}$/;
/** Upper-case letters and digits: the carrier code goes into the Midnight shipment key. */
const CARRIER_CODE = /^[A-Z0-9]{1,16}$/;

// TextEncoder and TextDecoder, not Buffer: the codecs also run in a browser.
const textToHex = (text: string) => bytesToHex(new TextEncoder().encode(text));

/** The text the bytes spell, or undefined when they are not UTF-8. A leading byte-order mark is kept. */
function hexToText(hex: string): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(hexToBytes(hex));
  } catch {
    return undefined;
  }
}

function duplicates(values: string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

/**
 * Why a datum would be refused, or an empty list. Mirrors `datum_valid` in registry_rules.ak
 * (#8) and adds the off-chain rules: key hashes in form, carrier codes upper case and non-empty.
 */
export function registryDatumProblems(datum: RegistryDatum): string[] {
  const problems: string[] = [];
  if (!Number.isSafeInteger(datum.version) || datum.version < 1)
    problems.push("version must be a whole number of at least 1");
  if (!Number.isSafeInteger(datum.threshold) || datum.threshold < 1)
    problems.push("threshold must be at least 1");
  if (datum.threshold > datum.admins.length)
    problems.push(`threshold ${datum.threshold} is more than the ${datum.admins.length} admins`);

  const keys: [string, string[]][] = [
    ["admins", datum.admins],
    ["banks", datum.banks],
    ["carrier keys", datum.carriers.map((carrier) => carrier.keyHash)],
  ];
  for (const [what, values] of keys) {
    for (const value of values)
      if (!KEY_HASH.test(value)) problems.push(`${what}: "${value}" is not a 56-character key hash`);
    for (const value of duplicates(values)) problems.push(`${what}: ${value} appears more than once`);
  }

  const codes = datum.carriers.map((carrier) => carrier.code);
  for (const code of codes)
    if (!CARRIER_CODE.test(code))
      problems.push(`carrier code "${code}" must be 1 to 16 upper-case letters or digits`);
  for (const code of duplicates(codes)) problems.push(`carrier code ${code} appears more than once`);
  return problems;
}

export class RegistryDatumError extends Error {
  override name = "RegistryDatumError";
  constructor(readonly problems: string[]) {
    super(`invalid registry datum: ${problems.join("; ")}`);
  }
}

export function assertRegistryDatum(datum: RegistryDatum): RegistryDatum {
  const problems = registryDatumProblems(datum);
  if (problems.length > 0) throw new RegistryDatumError(problems);
  return datum;
}

/** The on-chain form. Refuses a datum the validator would refuse. */
export function encodeRegistryDatum(datum: RegistryDatum): PlutusJson {
  assertRegistryDatum(datum);
  return constr(0, [
    int(datum.version),
    map(datum.carriers.map((carrier) => [bytes(carrier.keyHash), bytes(textToHex(carrier.code))])),
    list(datum.banks.map(bytes)),
    list(datum.admins.map(bytes)),
    int(datum.threshold),
  ]);
}

function readCarrierCode(data: unknown, path: string): string {
  const code = hexToText(readBytes(data, path));
  if (code === undefined) throw new DatumDecodeError(path, "expected UTF-8 text");
  return code;
}

function readRegistryDatum(data: unknown, path: string): RegistryDatum {
  const [version, carriers, banks, admins, threshold] = readConstr(data, 0, 5, path);
  const keyHashes = (value: unknown, field: string) =>
    readList(value, at(path, field)).map((item, index) =>
      readSizedBytes(item, KEY_HASH_BYTES, atIndex(at(path, field), index)),
    );
  return {
    version: readSmallInt(version, at(path, "version")),
    carriers: readMap(carriers, at(path, "carriers")).map(([key, code], index) => {
      const entry = atIndex(at(path, "carriers"), index);
      return {
        keyHash: readSizedBytes(key, KEY_HASH_BYTES, at(entry, "key")),
        code: readCarrierCode(code, at(entry, "code")),
      };
    }),
    banks: keyHashes(banks, "banks"),
    admins: keyHashes(admins, "admins"),
    threshold: readSmallInt(threshold, at(path, "threshold")),
  };
}

/**
 * Reads an on-chain registry datum, strictly. Throws `DatumDecodeError` naming the field, for
 * example `banks[1]: expected 28 bytes, got 27`.
 */
export const decodeRegistryDatum = (data: unknown): RegistryDatum =>
  decodeAs("RegistryDatum", data, readRegistryDatum);
