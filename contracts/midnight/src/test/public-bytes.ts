/*
 * Privacy checks over what a call makes public: its arguments, its result, its ledger
 * operations, and the decoded ledger. The walkers follow the value itself, so a new ledger field
 * or a new operation is covered without editing a list.
 */
import { toHex } from "../witnesses.js";

const isIterable = (value: object): value is Iterable<unknown> =>
  typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function";

/**
 * Every byte string inside `value`, as hex: in arrays, maps, sets, plain objects, and anything
 * iterable (the compiler's Map ADT yields `[key, value]` pairs). Functions are skipped.
 */
export function collectBytes(value: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<object>();
  const walk = (item: unknown): void => {
    if (item instanceof Uint8Array) {
      found.push(toHex(item));
      return;
    }
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    if (item instanceof Map) {
      for (const [key, entry] of item) {
        walk(key);
        walk(entry);
      }
      return;
    }
    if (isIterable(item)) {
      for (const entry of item) walk(entry);
      return;
    }
    for (const entry of Object.values(item)) walk(entry);
  };
  walk(value);
  return found;
}

/**
 * The on-chain form of a byte string: the VM stores a value without its trailing zero bytes.
 * A test vector that shrinks below 16 bytes would match by accident, so it is refused.
 */
export function needle(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  if (end < 16) throw new Error("this test vector is too short to search for once its zeros are trimmed");
  return toHex(bytes.subarray(0, end));
}

/** A field element as the VM stores it: little-endian bytes. */
export function fieldBytes(field: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let rest = field;
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/** True when `secret` appears inside any byte string of `value`. Containment, not equality. */
export function reveals(value: unknown, secret: Uint8Array): boolean {
  const target = needle(secret);
  return collectBytes(value).some((hex) => hex.includes(target));
}

/** `value` as text with a fixed layout, for comparing what two calls made public. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item instanceof Uint8Array) return `0x${toHex(item)}`;
    if (typeof item === "bigint") return `${item}n`;
    if (item instanceof Map) return [...(item as Map<unknown, unknown>).entries()];
    return item;
  });
}
