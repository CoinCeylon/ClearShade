import { DatumError } from "../chain/plutus-json";

import { bytesToHex, type Cbor } from "./cbor";

/*
 * Plutus data read from CBOR, in the same "detailed JSON" form Koios gives for a datum on chain:
 *
 *   { "constructor": 0, "fields": [...] }   { "int": 1 }   { "bytes": "ca00…" }
 *   { "list": [...] }                       { "map": [{ "k": …, "v": … }] }
 *
 * So one set of datum readers (lib/chain) serves both: a datum read from Cardano, and a datum
 * inside a transaction that is about to be signed.
 */

function integer(value: bigint): { int: number } {
  // The datum readers refuse a number that JavaScript cannot hold exactly. So does this.
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER))
    throw new DatumError("an integer too large to read exactly");
  return { int: Number(value) };
}

function bignum(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

export function plutusJson(data: Cbor): unknown {
  switch (data.kind) {
    case "uint":
    case "nint":
      return integer(data.value);
    case "bytes":
      return { bytes: bytesToHex(data.value) };
    case "array":
      return { list: data.items.map(plutusJson) };
    case "map":
      return { map: data.entries.map(([key, value]) => ({ k: plutusJson(key), v: plutusJson(value) })) };
    case "tag": {
      const { tag, value } = data;
      if (tag === 2n && value.kind === "bytes") return integer(bignum(value.value));
      if (tag === 3n && value.kind === "bytes") return integer(-1n - bignum(value.value));
      // Constructors 0 to 6, then 7 to 127, each with its fields as a list.
      const constructor =
        tag >= 121n && tag <= 127n
          ? Number(tag - 121n)
          : tag >= 1280n && tag <= 1400n
            ? Number(tag - 1273n)
            : -1;
      if (constructor >= 0 && value.kind === "array")
        return { constructor, fields: value.items.map(plutusJson) };
      // Any other constructor number: the number, then the fields.
      if (tag === 102n && value.kind === "array" && value.items.length === 2) {
        const [number, fields] = value.items;
        if (number?.kind === "uint" && fields?.kind === "array")
          return { constructor: integer(number.value).int, fields: fields.items.map(plutusJson) };
      }
      throw new DatumError("an unknown tag in Plutus data");
    }
    default:
      throw new DatumError("a value Plutus data never holds");
  }
}
