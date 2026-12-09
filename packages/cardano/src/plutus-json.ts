/*
 * Plutus data in the detailed JSON schema (`{ constructor, fields }`, `{ bytes }`, `{ int }`,
 * `{ list }`, `{ map }`), the form cardano-cli, Koios and Mesh's "JSON" data type all use.
 * The codecs build and read on-chain data through these helpers only.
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

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new PlutusJsonError(`${what}: expected an object`);
  return value as Record<string, unknown>;
}

/** The fields of a constructor with the given index and number of fields. */
export function readConstr(value: unknown, constructor: number, arity: number, what: string): unknown[] {
  const node = record(value, what);
  // Read as an own property: every object inherits a `constructor` function.
  const raw = Object.hasOwn(node, "constructor") ? (node.constructor as unknown) : undefined;
  // Koios sends a number; Mesh's CBOR decoder gives a bigint.
  const tag = typeof raw === "bigint" ? Number(raw) : raw;
  if (tag !== constructor || !Array.isArray(node.fields) || node.fields.length !== arity)
    throw new PlutusJsonError(`${what}: expected constructor ${constructor} with ${arity} fields`);
  return node.fields as unknown[];
}

export function readBytes(value: unknown, what: string): string {
  const node = record(value, what);
  if (typeof node.bytes !== "string" || !/^(?:[0-9a-f]{2})*$/.test(node.bytes))
    throw new PlutusJsonError(`${what}: expected bytes`);
  return node.bytes;
}

export function readInt(value: unknown, what: string): bigint {
  const raw = record(value, what).int;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "string" && /^-?\d+$/.test(raw)) return BigInt(raw);
  throw new PlutusJsonError(`${what}: expected an integer`);
}

export function readList(value: unknown, what: string): unknown[] {
  const node = record(value, what);
  if (!Array.isArray(node.list)) throw new PlutusJsonError(`${what}: expected a list`);
  return node.list as unknown[];
}

export function readMap(value: unknown, what: string): [unknown, unknown][] {
  const node = record(value, what);
  if (!Array.isArray(node.map)) throw new PlutusJsonError(`${what}: expected a map`);
  return (node.map as unknown[]).map((entry, index) => {
    const pair = record(entry, `${what}[${index}]`);
    return [pair.k, pair.v];
  });
}
