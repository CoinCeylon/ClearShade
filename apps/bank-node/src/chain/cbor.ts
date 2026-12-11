/*
 * A small CBOR reader for Cardano transactions (RFC 8949). It is written here, and not taken
 * from a wallet library, because the signing policy (policy/signing-policy.ts) decides on what
 * this reader returns: it must be strict, and it must be plain enough to read in one sitting.
 *
 *   - Every item remembers where its bytes start and end, so a caller can compare or hash the
 *     exact bytes that were sent (a datum, the transaction body).
 *   - Anything it does not understand is an error, never a guess: a reserved additional-info
 *     value, a float, a simple value other than null, true and false, bytes left over.
 *   - Indefinite-length arrays, maps and byte strings are read, because Cardano tools write them.
 */

export class CborError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CborError";
  }
}

export type CborItem = { start: number; end: number } & (
  | { type: "uint" | "nint"; value: bigint }
  | { type: "bytes"; value: Uint8Array }
  | { type: "text"; value: string }
  | { type: "array"; items: CborItem[] }
  | { type: "map"; entries: [CborItem, CborItem][] }
  | { type: "tag"; tag: bigint; item: CborItem }
  | { type: "simple"; value: null | boolean }
);

/** How deep items may nest. A transaction needs under 20; a hostile input cannot go further. Custody (apps/api) uses the same limit. */
const MAX_DEPTH = 32;

const BREAK = Symbol("break");

/** Decodes exactly one item that fills `bytes`. */
export function decodeCbor(bytes: Uint8Array): CborItem {
  let at = 0;

  const need = (count: number) => {
    if (at + count > bytes.length) throw new CborError("the CBOR ends in the middle of an item");
  };
  const byte = () => {
    need(1);
    const value = bytes[at];
    at += 1;
    return value ?? 0;
  };
  const argument = (info: number): bigint => {
    if (info < 24) return BigInt(info);
    if (info > 27) throw new CborError(`additional information ${info} is not a length`);
    const size = 1 << (info - 24);
    need(size);
    let value = 0n;
    for (let index = 0; index < size; index += 1) value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
    at += size;
    return value;
  };
  const length = (info: number): number => {
    const value = argument(info);
    if (value > BigInt(bytes.length)) throw new CborError("a length is larger than the input");
    return Number(value);
  };

  const item = (depth: number, allowBreak = false): CborItem | typeof BREAK => {
    if (depth > MAX_DEPTH) throw new CborError("the CBOR nests too deeply");
    const start = at;
    const initial = byte();
    const major = initial >> 5;
    const info = initial & 0x1f;
    const one = (): CborItem => {
      const next = item(depth + 1);
      if (next === BREAK) throw new CborError("a break where an item was expected");
      return next;
    };

    switch (major) {
      case 0:
        return { type: "uint", value: argument(info), start, end: at };
      case 1:
        return { type: "nint", value: -1n - argument(info), start, end: at };
      case 2:
      case 3: {
        const chunks: Uint8Array[] = [];
        if (info === 31) {
          for (;;) {
            const head = byte();
            if (head === 0xff) break;
            if (head >> 5 !== major || (head & 0x1f) === 31)
              throw new CborError("a chunk of an indefinite string has the wrong type");
            const size = length(head & 0x1f);
            need(size);
            chunks.push(bytes.subarray(at, at + size));
            at += size;
          }
        } else {
          const size = length(info);
          need(size);
          chunks.push(bytes.subarray(at, at + size));
          at += size;
        }
        const whole = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          whole.set(chunk, offset);
          offset += chunk.length;
        }
        if (major === 2) return { type: "bytes", value: whole, start, end: at };
        try {
          return {
            type: "text",
            value: new TextDecoder("utf-8", { fatal: true }).decode(whole),
            start,
            end: at,
          };
        } catch {
          throw new CborError("a text string is not UTF-8");
        }
      }
      case 4: {
        const items: CborItem[] = [];
        if (info === 31) {
          for (;;) {
            const next = item(depth + 1, true);
            if (next === BREAK) break;
            items.push(next);
          }
        } else {
          const count = length(info);
          for (let index = 0; index < count; index += 1) items.push(one());
        }
        return { type: "array", items, start, end: at };
      }
      case 5: {
        const entries: [CborItem, CborItem][] = [];
        if (info === 31) {
          for (;;) {
            const key = item(depth + 1, true);
            if (key === BREAK) break;
            entries.push([key, one()]);
          }
        } else {
          const count = length(info);
          for (let index = 0; index < count; index += 1) entries.push([one(), one()]);
        }
        return { type: "map", entries, start, end: at };
      }
      case 6: {
        const tag = argument(info);
        return { type: "tag", tag, item: one(), start, end: at };
      }
      default: {
        if (info === 31) {
          if (allowBreak) return BREAK;
          throw new CborError("a break outside an indefinite-length item");
        }
        if (info === 20) return { type: "simple", value: false, start, end: at };
        if (info === 21) return { type: "simple", value: true, start, end: at };
        if (info === 22) return { type: "simple", value: null, start, end: at };
        throw new CborError("floats and other simple values are not used in a transaction");
      }
    }
  };

  const decoded = item(0);
  if (decoded === BREAK) throw new CborError("a break where an item was expected");
  if (at !== bytes.length) throw new CborError("bytes are left over after the CBOR item");
  return decoded;
}

/** The bytes of an item, exactly as they were in the input. */
export const rawBytes = (bytes: Uint8Array, item: CborItem): Uint8Array =>
  bytes.subarray(item.start, item.end);
