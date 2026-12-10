/*
 * Plutus data in the detailed JSON schema (`{ constructor, fields }`, `{ bytes }`, `{ int }`,
 * `{ list }`, `{ map }`), the form cardano-cli, Koios and Mesh's "JSON" data type all use.
 * The codecs build and read on-chain data through these helpers only.
 *
 * The builders give exactly what Mesh's `conStr`, `byteString`, `integer`, `list` and `assocMap`
 * give (a test holds them equal). They are written here, not imported, so that the codecs can run
 * in a browser without Mesh and its chain providers.
 *
 * The readers take `unknown`: anyone can put any datum at a script address, so nothing about the
 * shape is assumed. Each reader names the place it was reading (`status.pledge.lender`) when it
 * refuses.
 */

export type PlutusJson =
  | { constructor: number; fields: PlutusJson[] }
  | { bytes: string }
  | { int: number | bigint }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

export const constr = (constructor: number, fields: PlutusJson[] = []): PlutusJson => ({
  constructor,
  fields,
});
export const bytes = (hex: string): PlutusJson => ({ bytes: hex });
export const int = (value: number | bigint): PlutusJson => ({ int: value });
export const list = (items: PlutusJson[]): PlutusJson => ({ list: items });
export const map = (entries: [PlutusJson, PlutusJson][]): PlutusJson => ({
  map: entries.map(([k, v]) => ({ k, v })),
});

/** A V3 `OutputReference`: `Constr 0 [transaction_id, output_index]`. */
export const outputReference = (txHash: string, outputIndex: number): PlutusJson =>
  constr(0, [bytes(txHash), int(outputIndex)]);

export class PlutusJsonError extends Error {
  override name = "PlutusJsonError";
}

/**
 * On-chain data that is not in the expected shape. `path` is where, in the names the Aiken types
 * use (`status.pledge.claim_commitment`), or the name of the type for the outermost value.
 */
export class DatumDecodeError extends PlutusJsonError {
  override name = "DatumDecodeError";
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: ${reason}`);
  }
}

/** A value that cannot be written on-chain: a hash of the wrong length, say. */
export class DatumEncodeError extends PlutusJsonError {
  override name = "DatumEncodeError";
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: ${reason}`);
  }
}

/** The path of a field inside the value at `path`; the outermost value has the path "". */
export const at = (path: string, field: string): string => (path === "" ? field : `${path}.${field}`);

/** The path of an element of the list or map at `path`. */
export const atIndex = (path: string, index: number): string => `${path}[${index}]`;

const LOWER_HEX = /^(?:[0-9a-f]{2})*$/;

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value !== "object") return `a ${typeof value}`;
  const node = value as Record<string, unknown>;
  for (const [key, kind] of [
    ["constructor", "a constructor"],
    ["bytes", "bytes"],
    ["int", "an integer"],
    ["list", "a list"],
    ["map", "a map"],
  ] as const)
    if (Object.hasOwn(node, key)) return kind;
  return "an object that is not Plutus data";
}

/** The node as a record with exactly the given keys: a node of one kind carries nothing else. */
function node(
  value: unknown,
  keys: readonly string[],
  expected: string,
  path: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new DatumDecodeError(path, `expected ${expected}, got ${describe(value)}`);
  const record = value as Record<string, unknown>;
  // Own properties only: every object inherits a `constructor` function.
  if (!keys.every((key) => Object.hasOwn(record, key)))
    throw new DatumDecodeError(path, `expected ${expected}, got ${describe(value)}`);
  const extra = Object.keys(record).filter((key) => !keys.includes(key));
  if (extra.length > 0) throw new DatumDecodeError(path, `expected ${expected} only, got also "${extra[0]}"`);
  return record;
}

/** A constructor's index and fields, whatever the index is. */
export function readVariant(value: unknown, path: string): { index: number; fields: unknown[] } {
  const record = node(value, ["constructor", "fields"], "a constructor", path);
  const raw = record.constructor;
  // Koios sends a number; Mesh's CBOR decoder gives a bigint.
  const index = typeof raw === "bigint" && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : raw;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0)
    throw new DatumDecodeError(path, "expected a constructor index that is a whole number from 0");
  if (!Array.isArray(record.fields))
    throw new DatumDecodeError(path, "expected a constructor with a field list");
  return { index, fields: record.fields as unknown[] };
}

/** Refuses a constructor that does not have exactly `arity` fields. */
export function expectFields(fields: unknown[], arity: number, path: string): unknown[] {
  if (fields.length !== arity)
    throw new DatumDecodeError(
      path,
      `expected ${arity} ${arity === 1 ? "field" : "fields"}, got ${fields.length}`,
    );
  return fields;
}

/** The fields of a constructor with the given index and number of fields. */
export function readConstr(value: unknown, constructor: number, arity: number, path: string): unknown[] {
  const { index, fields } = readVariant(value, path);
  if (index !== constructor)
    throw new DatumDecodeError(path, `expected constructor ${constructor}, got ${index}`);
  return expectFields(fields, arity, path);
}

/** Bytes as lower-case hexadecimal, of any length. */
export function readBytes(value: unknown, path: string): string {
  const hex = node(value, ["bytes"], "bytes", path).bytes;
  if (typeof hex !== "string" || !LOWER_HEX.test(hex))
    throw new DatumDecodeError(path, "expected bytes as lower-case hexadecimal");
  return hex;
}

/** Bytes of exactly `size` bytes: 28 for a key hash or policy ID, 32 for a hash or commitment. */
export function readSizedBytes(value: unknown, size: number, path: string): string {
  const hex = readBytes(value, path);
  if (hex.length !== size * 2)
    throw new DatumDecodeError(path, `expected ${size} bytes, got ${hex.length / 2}`);
  return hex;
}

/** An integer of any size. */
export function readInt(value: unknown, path: string): bigint {
  const raw = node(value, ["int"], "an integer", path).int;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
  if (typeof raw === "bigint") return raw;
  // Some chain readers send large integers as text.
  if (typeof raw === "string" && /^-?\d+$/.test(raw)) return BigInt(raw);
  throw new DatumDecodeError(path, "expected an integer");
}

/** An integer that a JavaScript number holds exactly and that is at least `min`: a count or an index. */
export function readSmallInt(value: unknown, path: string, min = Number.MIN_SAFE_INTEGER): number {
  const big = readInt(value, path);
  if (big < BigInt(min) || big > BigInt(Number.MAX_SAFE_INTEGER))
    throw new DatumDecodeError(
      path,
      min === Number.MIN_SAFE_INTEGER
        ? `expected an integer between -(2^53 - 1) and 2^53 - 1, got ${big}`
        : `expected an integer from ${min} to 2^53 - 1, got ${big}`,
    );
  return Number(big);
}

export function readList(value: unknown, path: string): unknown[] {
  const items = node(value, ["list"], "a list", path).list;
  if (!Array.isArray(items)) throw new DatumDecodeError(path, "expected a list");
  return items as unknown[];
}

export function readMap(value: unknown, path: string): [unknown, unknown][] {
  const entries = node(value, ["map"], "a map", path).map;
  if (!Array.isArray(entries)) throw new DatumDecodeError(path, "expected a map");
  return (entries as unknown[]).map((entry, index) => {
    const pair = node(entry, ["k", "v"], "a map entry with k and v", atIndex(path, index));
    return [pair.k, pair.v];
  });
}

/** An Aiken `Option`: `Some(x)` is `Constr 0 [x]`, `None` is `Constr 1 []`. */
export function readOption<T>(
  value: unknown,
  path: string,
  read: (inner: unknown, path: string) => T,
): T | null {
  const { index, fields } = readVariant(value, path);
  if (index === 0) return read(expectFields(fields, 1, path)[0], path);
  if (index === 1) {
    expectFields(fields, 0, path);
    return null;
  }
  throw new DatumDecodeError(path, `expected constructor 0 (Some) or 1 (None), got ${index}`);
}

/** Runs a decoder on the outermost value: a refusal there is named after the type. */
export function decodeAs<T>(type: string, data: unknown, read: (data: unknown, path: string) => T): T {
  try {
    return read(data, "");
  } catch (error) {
    if (error instanceof DatumDecodeError && error.path === "")
      throw new DatumDecodeError(type, error.reason);
    throw error;
  }
}

// --- Writers: they refuse a value that would not be valid on-chain data -----------------------

/** Runs an encoder on the outermost value: a refusal there is named after the type. */
export function encodeAs(type: string, write: (path: string) => PlutusJson): PlutusJson {
  try {
    return write("");
  } catch (error) {
    if (error instanceof DatumEncodeError && error.path === "")
      throw new DatumEncodeError(type, error.reason);
    throw error;
  }
}

/** Bytes of exactly `size` bytes, given as lower-case hexadecimal. */
export function sizedBytes(hex: unknown, size: number, path: string): PlutusJson {
  if (typeof hex !== "string" || !LOWER_HEX.test(hex))
    throw new DatumEncodeError(path, "expected bytes as lower-case hexadecimal");
  if (hex.length !== size * 2)
    throw new DatumEncodeError(path, `expected ${size} bytes, got ${hex.length / 2}`);
  return bytes(hex);
}

/** An integer given as a bigint: amounts and times are never JavaScript numbers. */
export function bigInteger(value: unknown, path: string): PlutusJson {
  if (typeof value !== "bigint") throw new DatumEncodeError(path, `expected a bigint, got a ${typeof value}`);
  return int(value);
}

/** A count or an index given as a JavaScript number: a whole number of at least `min`. */
export function smallInteger(value: unknown, path: string, min: number): PlutusJson {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw new DatumEncodeError(path, `expected a whole number from ${min} to 2^53 - 1`);
  return int(value);
}

/** An Aiken `Option`. */
export const optionOf = (inner: PlutusJson | null): PlutusJson =>
  inner === null ? constr(1) : constr(0, [inner]);
