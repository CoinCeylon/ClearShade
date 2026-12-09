/*
 * Readers for Plutus data in the "detailed JSON" form that Koios returns as `inline_datum.value`:
 *
 *   { "constructor": 0, "fields": [...] }   { "int": 1 }   { "bytes": "ca00…" }
 *   { "list": [...] }                       { "map": [{ "k": …, "v": … }] }
 *
 * Every reader takes `unknown` and throws `DatumError` on anything it does not expect. A datum is
 * written by whoever made the transaction, so nothing about its shape is assumed.
 */

export class DatumError extends Error {
  override name = "DatumError";
}

function record(data: unknown, what: string): Record<string, unknown> {
  if (typeof data !== "object" || data === null || Array.isArray(data))
    throw new DatumError(`expected ${what}`);
  return data as Record<string, unknown>;
}

export type Constr = { constructor: number; fields: unknown[] };

export function asConstr(data: unknown): Constr {
  const { constructor, fields } = record(data, "a constructor");
  // `constructor` exists on every object through its prototype, so check the type, not presence.
  if (typeof constructor !== "number" || !Number.isInteger(constructor) || constructor < 0)
    throw new DatumError("expected a constructor");
  if (!Array.isArray(fields)) throw new DatumError("constructor has no field list");
  return { constructor, fields: fields as unknown[] };
}

/** The fields of a constructor with exactly this tag and this many fields. */
export function constr(data: unknown, tag: number, count: number): unknown[] {
  const { constructor, fields } = asConstr(data);
  if (constructor !== tag) throw new DatumError(`expected constructor ${tag}, found ${constructor}`);
  if (fields.length !== count) throw new DatumError(`expected ${count} fields, found ${fields.length}`);
  return fields;
}

/**
 * An integer. JSON numbers above 2^53 lose digits when parsed, so anything outside the safe range
 * is refused instead of shown wrong.
 */
export function int(data: unknown): number {
  const value = record(data, "an integer").int;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new DatumError("expected an integer");
  return value;
}

/** A byte string as lower-case hex. With `length`, it must be exactly that many bytes. */
export function bytes(data: unknown, length?: number): string {
  const value = record(data, "a byte string").bytes;
  if (typeof value !== "string" || !/^(?:[0-9a-f]{2})*$/i.test(value))
    throw new DatumError("expected a byte string");
  if (length !== undefined && value.length !== length * 2)
    throw new DatumError(`expected ${length} bytes, found ${value.length / 2}`);
  return value.toLowerCase();
}

export function list(data: unknown): unknown[] {
  const value = record(data, "a list").list;
  if (!Array.isArray(value)) throw new DatumError("expected a list");
  return value as unknown[];
}

/** A map as its entries, in the order they are stored on-chain. */
export function map(data: unknown): { key: unknown; value: unknown }[] {
  const entries = record(data, "a map").map;
  if (!Array.isArray(entries)) throw new DatumError("expected a map");
  return (entries as unknown[]).map((entry) => {
    const pair = record(entry, "a map entry");
    if (!("k" in pair) || !("v" in pair)) throw new DatumError("map entry without key or value");
    return { key: pair.k, value: pair.v };
  });
}

/** Aiken's `Option`: `Some(x)` is constructor 0 with one field, `None` is constructor 1 with none. */
export function option<T>(data: unknown, decode: (inner: unknown) => T): T | null {
  const { constructor, fields } = asConstr(data);
  if (constructor === 0 && fields.length === 1) return decode(fields[0]);
  if (constructor === 1 && fields.length === 0) return null;
  throw new DatumError("expected an Option");
}
