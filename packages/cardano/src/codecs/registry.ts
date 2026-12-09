import {
  bytes,
  constr,
  int,
  list,
  map,
  readBytes,
  readConstr,
  readInt,
  readList,
  readMap,
  type PlutusJson,
} from "../plutus-json.js";

/*
 * The registry datum (DESIGN §5.2), as `RegistryDatum` in contracts/cardano/lib/clearshade/types.ak:
 *
 *   Constr 0 [version: Int, carriers: Map<key hash, code>, banks: List<key hash>,
 *             admins: List<key hash>, threshold: Int]
 *
 * First version (#10); #24 hardens it and adds golden CBOR tests.
 */

export type RegistryCarrier = {
  /** The carrier's Cardano key hash: 28 bytes in hexadecimal. */
  keyHash: string;
  /** The carrier code (SCAC or registry code): upper-case text such as "DEMO". */
  code: string;
};

export type RegistryDatum = {
  version: number;
  carriers: RegistryCarrier[];
  banks: string[];
  admins: string[];
  /** Admin signatures needed to update. */
  threshold: number;
};

/** The registry auth NFT's asset name: "registry" in hexadecimal. */
export const REGISTRY_ASSET_NAME = "7265676973747279";

const KEY_HASH = /^[0-9a-f]{56}$/;
/** Upper-case letters and digits: the carrier code goes into the Midnight shipment key. */
const CARRIER_CODE = /^[A-Z0-9]{1,16}$/;

const textToHex = (text: string) => Buffer.from(text, "utf8").toString("hex");
const hexToText = (hex: string) => Buffer.from(hex, "hex").toString("utf8");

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

/** Reads an on-chain registry datum. Throws if it is not in the expected shape. */
export function decodeRegistryDatum(data: unknown): RegistryDatum {
  const [version, carriers, banks, admins, threshold] = readConstr(data, 0, 5, "registry datum");
  return {
    version: Number(readInt(version, "version")),
    carriers: readMap(carriers, "carriers").map(([key, code], index) => ({
      keyHash: readBytes(key, `carriers[${index}].key`),
      code: hexToText(readBytes(code, `carriers[${index}].code`)),
    })),
    banks: readList(banks, "banks").map((bank, index) => readBytes(bank, `banks[${index}]`)),
    admins: readList(admins, "admins").map((admin, index) => readBytes(admin, `admins[${index}]`)),
    threshold: Number(readInt(threshold, "threshold")),
  };
}
