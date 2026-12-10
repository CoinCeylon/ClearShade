import type { PlutusJson } from "./plutus-json.js";

/*
 * Plutus data to and from CBOR, written as the ledger's `serialiseData` writes it. Aiken's
 * `cbor.serialise` is that same function, and the golden tests (test/golden.test.ts with
 * contracts/cardano/lib/clearshade/golden.ak) hold the two byte for byte.
 *
 * The rules of the encoding:
 *   - constructor 0 to 6 is tag 121 to 127; 7 to 127 is tag 1280 to 1400; anything larger is
 *     tag 102 around the two-element array [index, fields];
 *   - a list, or a constructor's fields, is an indefinite-length array (9f … ff) when it has
 *     elements and the empty array (80) when it has none;
 *   - a map is a definite-length map, in the order its entries were written;
 *   - bytes of up to 64 bytes are one byte string; longer bytes are an indefinite-length string
 *     (5f … ff) of 64-byte chunks;
 *   - an integer that fits 64 bits is a CBOR integer; a larger one is a big number (tag 2 or 3)
 *     around its bytes, chunked like any other bytes.
 *
 * Bytes matter because the title asset name is the hash of an encoded value, and a datum hash or
 * a script-data hash is over exactly these bytes.
 *
 * `fromCbor` reads everything the ledger accepts, which is more than `toCbor` writes: a datum made
 * by other software may use definite-length arrays or integers in a longer form. It refuses, with
 * a `PlutusCborError`, anything that is not Plutus data. No Node API is used: this runs in a browser.
 */

export class PlutusCborError extends Error {
  override name = "PlutusCborError";
}

const CHUNK = 64;
const UINT64_MAX = (1n << 64n) - 1n;
/** Deeper nesting than any real datum has; it keeps hostile input from exhausting the stack. */
const MAX_DEPTH = 128;

const LOWER_HEX = /^(?:[0-9a-f]{2})*$/;

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(data: Uint8Array): string {
  let hex = "";
  for (const byte of data) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// --- Writing ----------------------------------------------------------------------------------

/** The head of a CBOR item: its major type and its argument, in the shortest form. */
function head(major: number, argument: bigint): string {
  const type = major << 5;
  const byte = (value: number) => value.toString(16).padStart(2, "0");
  if (argument < 24n) return byte(type | Number(argument));
  if (argument < 1n << 8n) return byte(type | 24) + argument.toString(16).padStart(2, "0");
  if (argument < 1n << 16n) return byte(type | 25) + argument.toString(16).padStart(4, "0");
  if (argument < 1n << 32n) return byte(type | 26) + argument.toString(16).padStart(8, "0");
  return byte(type | 27) + argument.toString(16).padStart(16, "0");
}

function writeBytes(hex: string): string {
  const length = hex.length / 2;
  if (length <= CHUNK) return head(2, BigInt(length)) + hex;
  let out = "5f";
  for (let offset = 0; offset < hex.length; offset += CHUNK * 2) {
    const chunk = hex.slice(offset, offset + CHUNK * 2);
    out += head(2, BigInt(chunk.length / 2)) + chunk;
  }
  return `${out}ff`;
}

function writeInteger(value: bigint): string {
  if (value >= 0n && value <= UINT64_MAX) return head(0, value);
  if (value < 0n && -1n - value <= UINT64_MAX) return head(1, -1n - value);
  const magnitude = value >= 0n ? value : -1n - value;
  const hex = magnitude.toString(16);
  return (value >= 0n ? "c2" : "c3") + writeBytes(hex.length % 2 === 0 ? hex : `0${hex}`);
}

function writeArray(items: PlutusJson[], depth: number): string {
  if (items.length === 0) return "80";
  return `9f${items.map((item) => write(item, depth + 1)).join("")}ff`;
}

function write(data: PlutusJson, depth: number): string {
  if (depth > MAX_DEPTH) throw new PlutusCborError(`data is nested more than ${MAX_DEPTH} levels deep`);
  if (typeof data !== "object" || data === null) throw new PlutusCborError("not Plutus data");
  // Own properties only: every object inherits a `constructor` function.
  if (Object.hasOwn(data, "constructor") && "constructor" in data && "fields" in data) {
    const index = data.constructor;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || !Array.isArray(data.fields))
      throw new PlutusCborError("a constructor needs a whole-number index from 0 and a field list");
    const fields = writeArray(data.fields, depth);
    if (index <= 6) return head(6, BigInt(121 + index)) + fields;
    if (index <= 127) return head(6, BigInt(1280 + index - 7)) + fields;
    return `${head(6, 102n)}82${head(0, BigInt(index))}${fields}`;
  }
  if ("bytes" in data) {
    if (typeof data.bytes !== "string" || !LOWER_HEX.test(data.bytes))
      throw new PlutusCborError("bytes must be lower-case hexadecimal");
    return writeBytes(data.bytes);
  }
  if ("int" in data) {
    if (typeof data.int === "bigint") return writeInteger(data.int);
    if (typeof data.int === "number" && Number.isSafeInteger(data.int)) return writeInteger(BigInt(data.int));
    throw new PlutusCborError("an integer must be a bigint or a whole number that a number holds exactly");
  }
  if ("list" in data) {
    if (!Array.isArray(data.list)) throw new PlutusCborError("a list must be an array");
    return writeArray(data.list, depth);
  }
  if ("map" in data) {
    if (!Array.isArray(data.map)) throw new PlutusCborError("a map must be an array of entries");
    return (
      head(5, BigInt(data.map.length)) +
      data.map.map((entry) => write(entry.k, depth + 1) + write(entry.v, depth + 1)).join("")
    );
  }
  throw new PlutusCborError("not Plutus data");
}

/** The CBOR of Plutus data, in lower-case hexadecimal, exactly as `serialiseData` gives it. */
export function toCbor(data: PlutusJson): string {
  return write(data, 0);
}

// --- Reading ----------------------------------------------------------------------------------

const BREAK = 0xff;

class Reader {
  offset = 0;
  constructor(private readonly data: Uint8Array) {}

  get atEnd(): boolean {
    return this.offset === this.data.length;
  }

  fail(reason: string): never {
    throw new PlutusCborError(`${reason} (at byte ${this.offset})`);
  }

  peek(): number {
    const byte = this.data[this.offset];
    if (byte === undefined) this.fail("the data ends too early");
    return byte;
  }

  /** The next `count` bytes. A count larger than what is left, however large, fails here. */
  take(count: number): Uint8Array {
    if (this.offset + count > this.data.length) this.fail("the data ends too early");
    const slice = this.data.subarray(this.offset, this.offset + count);
    this.offset += count;
    return slice;
  }

  /** The next item's head. `argument` is null for an indefinite-length item. */
  head(): { major: number; argument: bigint | null } {
    const first = this.take(1)[0] ?? 0;
    const major = first >> 5;
    const info = first & 0x1f;
    if (info < 24) return { major, argument: BigInt(info) };
    if (info <= 27) {
      let argument = 0n;
      for (const byte of this.take(1 << (info - 24))) argument = (argument << 8n) | BigInt(byte);
      return { major, argument };
    }
    if (info === 31 && (major === 2 || major === 4 || major === 5)) return { major, argument: null };
    this.offset -= 1;
    return this.fail("this is not well-formed CBOR");
  }

  /** A byte string whose head has been read, as hexadecimal. */
  bytes(argument: bigint | null): string {
    if (argument !== null) return bytesToHex(this.take(Number(argument)));
    let hex = "";
    while (this.peek() !== BREAK) {
      const chunk = this.head();
      if (chunk.major !== 2 || chunk.argument === null)
        this.fail("a chunk of a byte string must be a byte string");
      hex += bytesToHex(this.take(Number(chunk.argument)));
    }
    this.offset += 1;
    return hex;
  }

  /** An array whose head has been read. */
  array(argument: bigint | null, depth: number): PlutusJson[] {
    const items: PlutusJson[] = [];
    if (argument !== null) {
      const count = Number(argument);
      for (let i = 0; i < count; i++) items.push(this.item(depth + 1));
      return items;
    }
    while (this.peek() !== BREAK) items.push(this.item(depth + 1));
    this.offset += 1;
    return items;
  }

  /** The fields of a constructor: the next item must be an array. */
  fields(depth: number): PlutusJson[] {
    const { major, argument } = this.head();
    if (major !== 4) this.fail("a constructor's fields must be an array");
    return this.array(argument, depth);
  }

  item(depth: number): PlutusJson {
    if (depth > MAX_DEPTH) this.fail(`the data is nested more than ${MAX_DEPTH} levels deep`);
    const start = this.offset;
    const { major, argument } = this.head();
    switch (major) {
      case 0:
        return { int: argument ?? 0n };
      case 1:
        return { int: -1n - (argument ?? 0n) };
      case 2:
        return { bytes: this.bytes(argument) };
      case 4:
        return { list: this.array(argument, depth) };
      case 5: {
        const entries: { k: PlutusJson; v: PlutusJson }[] = [];
        const entry = () => entries.push({ k: this.item(depth + 1), v: this.item(depth + 1) });
        if (argument !== null) {
          const count = Number(argument);
          for (let i = 0; i < count; i++) entry();
        } else {
          while (this.peek() !== BREAK) entry();
          this.offset += 1;
        }
        return { map: entries };
      }
      case 6: {
        const tag = argument ?? 0n;
        if (tag === 2n || tag === 3n) {
          const inner = this.head();
          if (inner.major !== 2) this.fail("a big number must hold a byte string");
          const hex = this.bytes(inner.argument);
          const magnitude = hex === "" ? 0n : BigInt(`0x${hex}`);
          return { int: tag === 2n ? magnitude : -1n - magnitude };
        }
        if (tag >= 121n && tag <= 127n) return { constructor: Number(tag) - 121, fields: this.fields(depth) };
        if (tag >= 1280n && tag <= 1400n)
          return { constructor: Number(tag) - 1280 + 7, fields: this.fields(depth) };
        if (tag === 102n) {
          const pair = this.head();
          if (pair.major !== 4 || pair.argument !== 2n)
            this.fail("tag 102 must hold an array of a constructor index and its fields");
          const index = this.head();
          if (index.major !== 0 || index.argument === null)
            this.fail("a constructor index must be a whole number");
          if (index.argument > BigInt(Number.MAX_SAFE_INTEGER))
            this.fail("the constructor index is too large");
          return { constructor: Number(index.argument), fields: this.fields(depth) };
        }
        this.offset = start;
        return this.fail(`tag ${tag} is not Plutus data`);
      }
      default:
        this.offset = start;
        return this.fail("text, floating-point numbers and simple values are not Plutus data");
    }
  }
}

/**
 * Plutus data from its CBOR in hexadecimal. Integers come back as bigints and bytes as lower-case
 * hexadecimal. Throws `PlutusCborError` on anything that is not one whole item of Plutus data.
 */
export function fromCbor(hex: string): PlutusJson {
  if (typeof hex !== "string" || !/^(?:[0-9a-fA-F]{2})+$/.test(hex))
    throw new PlutusCborError("expected CBOR as hexadecimal");
  const reader = new Reader(hexToBytes(hex));
  const data = reader.item(0);
  if (!reader.atEnd) reader.fail("there is more data after the first item");
  return data;
}
