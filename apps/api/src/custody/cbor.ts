/*
 * A CBOR reader for the one thing custody must read exactly: a Cardano transaction.
 *
 * It keeps where every item begins and ends in the input, because what custody signs is the hash of
 * the transaction body's bytes as they are, not of anything re-encoded. It reads what the ledger
 * reads (definite and indefinite lengths, integers in any width) and refuses the rest: floats,
 * reserved encodings, nesting deeper than any transaction has, input that ends early, and bytes
 * left over after the item.
 */

export class CborError extends Error {
  override name = "CborError";
}

export type CborValue =
  | { kind: "uint"; value: bigint }
  /** A negative integer, as its value (always below zero). */
  | { kind: "nint"; value: bigint }
  | { kind: "bytes"; value: Uint8Array }
  | { kind: "text"; value: string }
  | { kind: "array"; items: CborItem[] }
  /** Entries in the order they were written. Duplicate keys are kept, for the caller to refuse. */
  | { kind: "map"; entries: [CborItem, CborItem][] }
  | { kind: "tag"; tag: bigint; item: CborItem }
  /** 20 false, 21 true, 22 null. */
  | { kind: "simple"; value: number };

/** A value and the half-open range of input bytes that holds it. */
export type CborItem = CborValue & { start: number; end: number };

const MAX_DEPTH = 32;
const BREAK = 0xff;

class Reader {
  offset = 0;
  constructor(private readonly input: Uint8Array) {}

  private byte(): number {
    const value = this.input[this.offset];
    if (value === undefined) throw new CborError("the input ends in the middle of an item");
    this.offset += 1;
    return value;
  }

  private take(length: number): Uint8Array {
    if (length > this.input.length - this.offset)
      throw new CborError("the input ends in the middle of an item");
    const out = this.input.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }

  /** The argument of an item head, or undefined for the indefinite-length marker. */
  private argument(info: number): bigint | undefined {
    if (info < 24) return BigInt(info);
    if (info === 31) return undefined;
    if (info > 27) throw new CborError("a reserved CBOR encoding");
    let value = 0n;
    for (const byte of this.take(1 << (info - 24))) value = (value << 8n) | BigInt(byte);
    return value;
  }

  private length(argument: bigint): number {
    if (argument > BigInt(this.input.length)) throw new CborError("an item is longer than the input");
    return Number(argument);
  }

  private peekBreak(): boolean {
    if (this.input[this.offset] !== BREAK) return false;
    this.offset += 1;
    return true;
  }

  item(depth: number): CborItem {
    if (depth > MAX_DEPTH) throw new CborError("the input is nested too deeply");
    const start = this.offset;
    const head = this.byte();
    const major = head >> 5;
    const argument = this.argument(head & 0x1f);
    const done = (value: CborValue): CborItem => ({ ...value, start, end: this.offset });

    switch (major) {
      case 0:
        if (argument === undefined) throw new CborError("an integer of indefinite length");
        return done({ kind: "uint", value: argument });
      case 1:
        if (argument === undefined) throw new CborError("an integer of indefinite length");
        return done({ kind: "nint", value: -1n - argument });
      case 2:
      case 3: {
        let bytes: Uint8Array;
        if (argument === undefined) {
          const chunks: Uint8Array[] = [];
          while (!this.peekBreak()) {
            const chunk = this.item(depth + 1);
            // Each chunk is a definite-length string of the same type.
            if (chunk.kind !== (major === 2 ? "bytes" : "text"))
              throw new CborError("a chunk of the wrong type in an indefinite-length string");
            chunks.push(chunk.kind === "bytes" ? chunk.value : new TextEncoder().encode(chunk.value));
          }
          bytes = Buffer.concat(chunks);
        } else bytes = this.take(this.length(argument));
        if (major === 2) return done({ kind: "bytes", value: Uint8Array.from(bytes) });
        try {
          return done({ kind: "text", value: new TextDecoder("utf-8", { fatal: true }).decode(bytes) });
        } catch {
          throw new CborError("a text string that is not UTF-8");
        }
      }
      case 4: {
        const items: CborItem[] = [];
        if (argument === undefined) while (!this.peekBreak()) items.push(this.item(depth + 1));
        else for (let count = this.length(argument); count > 0; count -= 1) items.push(this.item(depth + 1));
        return done({ kind: "array", items });
      }
      case 5: {
        const entries: [CborItem, CborItem][] = [];
        const entry = () => entries.push([this.item(depth + 1), this.item(depth + 1)]);
        if (argument === undefined) while (!this.peekBreak()) entry();
        else for (let count = this.length(argument); count > 0; count -= 1) entry();
        return done({ kind: "map", entries });
      }
      case 6:
        if (argument === undefined) throw new CborError("a tag of indefinite length");
        return done({ kind: "tag", tag: argument, item: this.item(depth + 1) });
      default: {
        // Major type 7: only false, true and null are used in a transaction.
        const info = head & 0x1f;
        if (info === 20 || info === 21 || info === 22) return done({ kind: "simple", value: info });
        throw new CborError(
          info === 31 ? "a break outside an indefinite-length item" : "a float or an unknown simple value",
        );
      }
    }
  }
}

/** Reads exactly one item that fills the whole input. */
export function readCbor(input: Uint8Array): CborItem {
  const reader = new Reader(input);
  const item = reader.item(0);
  if (reader.offset !== input.length) throw new CborError("bytes are left over after the item");
  return item;
}
