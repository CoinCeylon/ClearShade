/**
 * Canonical JSON per RFC 8785 (JSON Canonicalization Scheme) for the values this project hashes:
 * plain objects, arrays, strings, finite numbers, booleans and null.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function wellFormed(s: string): string {
  if (LONE_SURROGATE.test(s)) throw new TypeError("canonicalJson: string is not well-formed UTF-16");
  return s;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function serialise(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: numbers must be finite");
      // ECMAScript number serialisation is exactly what RFC 8785 specifies (-0 becomes 0).
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(wellFormed(value));
    case "object": {
      if (Array.isArray(value)) return `[${value.map((v) => serialise(v)).join(",")}]`;
      if (!isPlainObject(value)) throw new TypeError("canonicalJson: only plain objects are allowed");
      const record = value as Record<string, unknown>;
      // Default sort compares UTF-16 code units, as RFC 8785 requires.
      const keys = Object.keys(record).sort();
      const members = keys.map((k) => {
        const v = record[k];
        if (v === undefined) throw new TypeError(`canonicalJson: undefined value at key "${k}"`);
        return `${JSON.stringify(wellFormed(k))}:${serialise(v)}`;
      });
      return `{${members.join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

/** RFC 8785 canonical JSON text. Throws on undefined, BigInt, functions, symbols, class instances,
 * non-finite numbers and strings with lone surrogates. */
export function canonicalJson(value: unknown): string {
  return serialise(value);
}
