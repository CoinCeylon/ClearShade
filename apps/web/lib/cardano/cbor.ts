/*
 * A strict CBOR reader (RFC 8949), for one purpose: reading a transaction the platform asks the
 * importer's wallet to sign, before the wallet is asked (issue #47, DESIGN §3.2).
 *
 * The wallet signs the hash of the transaction body's bytes. This reader reads those same bytes
 * and refuses whatever it does not fully understand: floating-point numbers, unknown simple
 * values, a map with the same key twice, bytes left over after the item. A refusal costs a retry;
 * a wrong reading could cost the importer its money.
 */

export class CborError extends Error {
  override name = "CborError";
}

export type Cbor =
  | { kind: "uint"; value: bigint }
  /** The number itself: below zero. */
  | { kind: "nint"; value: bigint }
  | { kind: "bytes"; value: Uint8Array }
  | { kind: "text"; value: string }
  | { kind: "array"; items: Cbor[] }
  | { kind: "map"; entries: [Cbor, Cbor][] }
  | { kind: "tag"; tag: bigint; value: Cbor }
  | { kind: "bool"; value: boolean }
  | { kind: "null" };

const HEX = /^(?:[0-9a-f]{2})*$/;

export function hexToBytes(hex: string): Uint8Array {
  if (!HEX.test(hex)) throw new CborError("not lower-case hexadecimal");
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++)
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Deeper than any transaction is. A deeper item is refused, not followed. */
const MAX_DEPTH = 48;
const BREAK = 0xff;

class Reader {
  private at = 0;
  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.at === this.bytes.length;
  }

  private byte(): number {
    const value = this.bytes[this.at];
    if (value === undefined) throw new CborError("the data ends early");
    this.at++;
    return value;
  }

  private take(length: bigint): Uint8Array {
    if (length > BigInt(this.bytes.length - this.at)) throw new CborError("the data ends early");
    const end = this.at + Number(length);
    const slice = this.bytes.slice(this.at, end);
    this.at = end;
    return slice;
  }

  /** The number that follows an item's first byte, or undefined for an indefinite length. */
  private argument(info: number): bigint | undefined {
    if (info < 24) return BigInt(info);
    if (info === 31) return undefined;
    if (info > 27) throw new CborError("a reserved length");
    let value = 0n;
    for (let left = 1 << (info - 24); left > 0; left--) value = (value << 8n) | BigInt(this.byte());
    return value;
  }

  private atBreak(): boolean {
    if (this.bytes[this.at] !== BREAK) return false;
    this.at++;
    return true;
  }

  /** The pieces of an indefinite-length byte or text string: each a definite string of the same kind. */
  private chunks(major: number): Uint8Array {
    const parts: Uint8Array[] = [];
    while (!this.atBreak()) {
      const first = this.byte();
      const length = first >> 5 === major ? this.argument(first & 31) : undefined;
      if (length === undefined) throw new CborError("a string piece of the wrong kind");
      parts.push(this.take(length));
    }
    const whole = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      whole.set(part, offset);
      offset += part.length;
    }
    return whole;
  }

  item(depth: number): Cbor {
    if (depth > MAX_DEPTH) throw new CborError("nested too deep");
    const first = this.byte();
    const major = first >> 5;
    const info = first & 31;

    if (major === 7) {
      if (info === 20) return { kind: "bool", value: false };
      if (info === 21) return { kind: "bool", value: true };
      if (info === 22) return { kind: "null" };
      // Floating-point numbers, `undefined`, other simple values, and a break with nothing to end.
      throw new CborError("a value a transaction never holds");
    }

    const argument = this.argument(info);
    switch (major) {
      case 0:
      case 1: {
        if (argument === undefined) throw new CborError("a number without a value");
        return major === 0 ? { kind: "uint", value: argument } : { kind: "nint", value: -1n - argument };
      }
      case 2:
        return { kind: "bytes", value: argument === undefined ? this.chunks(2) : this.take(argument) };
      case 3: {
        const raw = argument === undefined ? this.chunks(3) : this.take(argument);
        try {
          return { kind: "text", value: new TextDecoder("utf-8", { fatal: true }).decode(raw) };
        } catch {
          throw new CborError("text that is not UTF-8");
        }
      }
      case 4: {
        const items: Cbor[] = [];
        if (argument === undefined) while (!this.atBreak()) items.push(this.item(depth + 1));
        else {
          // Each item takes at least one byte, so a longer count than the data left is a lie.
          if (argument > BigInt(this.bytes.length - this.at)) throw new CborError("the data ends early");
          for (let left = argument; left > 0n; left--) items.push(this.item(depth + 1));
        }
        return { kind: "array", items };
      }
      case 5: {
        const entries: [Cbor, Cbor][] = [];
        const entry = () => entries.push([this.item(depth + 1), this.item(depth + 1)]);
        if (argument === undefined) while (!this.atBreak()) entry();
        else {
          if (argument * 2n > BigInt(this.bytes.length - this.at)) throw new CborError("the data ends early");
          for (let left = argument; left > 0n; left--) entry();
        }
        return { kind: "map", entries };
      }
      default: {
        if (argument === undefined) throw new CborError("a tag without a number");
        return { kind: "tag", tag: argument, value: this.item(depth + 1) };
      }
    }
  }
}

/** Reads exactly one item. Anything after it is refused. */
export function decodeCbor(bytes: Uint8Array): Cbor {
  const reader = new Reader(bytes);
  const item = reader.item(0);
  if (!reader.done) throw new CborError("bytes left over after the item");
  return item;
}

/* Readers for the shapes a transaction is made of. Each refuses anything else. */

export function asUint(item: Cbor | undefined, what: string): bigint {
  if (item?.kind !== "uint") throw new CborError(`${what}: expected a whole number`);
  return item.value;
}

/** A whole number small enough to be a JavaScript number without losing digits. */
export function asSmallUint(item: Cbor | undefined, what: string): number {
  const value = asUint(item, what);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new CborError(`${what}: too large`);
  return Number(value);
}

export function asBytes(item: Cbor | undefined, what: string, length?: number): Uint8Array {
  if (item?.kind !== "bytes") throw new CborError(`${what}: expected bytes`);
  if (length !== undefined && item.value.length !== length)
    throw new CborError(`${what}: expected ${length} bytes`);
  return item.value;
}

export function asArray(item: Cbor | undefined, what: string): Cbor[] {
  if (item?.kind !== "array") throw new CborError(`${what}: expected a list`);
  return item.items;
}

/** A set: a list, with or without the tag (258) that newer transactions put on it. */
export function asSet(item: Cbor | undefined, what: string): Cbor[] {
  return asArray(item?.kind === "tag" && item.tag === 258n ? item.value : item, what);
}

/** A map whose keys are whole numbers, each at most once. */
export function asNumberedMap(item: Cbor | undefined, what: string): Map<number, Cbor> {
  if (item?.kind !== "map") throw new CborError(`${what}: expected a map`);
  const map = new Map<number, Cbor>();
  for (const [key, value] of item.entries) {
    const number = asSmallUint(key, `${what} key`);
    if (map.has(number)) throw new CborError(`${what}: key ${number} twice`);
    map.set(number, value);
  }
  return map;
}

/** A map whose keys are byte strings, each at most once, as lower-case hexadecimal. */
export function asBytesMap(item: Cbor | undefined, what: string): Map<string, Cbor> {
  if (item?.kind !== "map") throw new CborError(`${what}: expected a map`);
  const map = new Map<string, Cbor>();
  for (const [key, value] of item.entries) {
    const hex = bytesToHex(asBytes(key, `${what} key`));
    if (map.has(hex)) throw new CborError(`${what}: key ${hex} twice`);
    map.set(hex, value);
  }
  return map;
}
