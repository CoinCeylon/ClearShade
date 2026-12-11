/*
 * Signed webhooks (issue #58). The signature covers the exact body bytes that were sent, prefixed
 * by the unix time in seconds, so a receiver can reject a replay older than five minutes.
 *
 * A header is `t=<seconds>,v1=<hex>`. While a secret is being rotated a second `v1=` is present;
 * either one verifying is enough.
 */
import { fromHex, hex, utf8 } from "./bytes.js";
import { hmacSha256 } from "./hash.js";

const TOLERANCE_SECONDS = 300;

function equal(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/** `t=<unix seconds>,v1=<hex hmac>`. `extra` is a previous secret still inside its overlap. */
export function signWebhook(secret: Uint8Array, rawBody: string, t: number, extra?: Uint8Array): string {
  const mac = (key: Uint8Array) => hex(hmacSha256(key, utf8(`${t}.${rawBody}`)));
  const parts = [`t=${t}`, `v1=${mac(secret)}`];
  if (extra !== undefined) parts.push(`v1=${mac(extra)}`);
  return parts.join(",");
}

function signatures(header: string): { t: number; macs: Uint8Array[] } | undefined {
  const pieces = header.split(",").map((piece) => piece.trim());
  let t: number | undefined;
  const macs: Uint8Array[] = [];
  for (const piece of pieces) {
    const cut = piece.indexOf("=");
    if (cut <= 0) return undefined;
    const name = piece.slice(0, cut);
    const value = piece.slice(cut + 1);
    if (name === "t") {
      if (!/^[0-9]{1,12}$/.test(value)) return undefined;
      t = Number(value);
    } else if (name === "v1") {
      if (!/^[0-9a-f]{64}$/.test(value)) return undefined;
      macs.push(fromHex(value));
    } else return undefined;
  }
  if (t === undefined || macs.length === 0) return undefined;
  return { t, macs };
}

/**
 * True when the header was made for this body, by this secret, within `toleranceSec` of `nowSec`.
 * A malformed header, a changed body and a stale timestamp are all false.
 */
export function verifyWebhook(
  secret: Uint8Array,
  rawBody: string,
  header: string,
  nowSec: number,
  toleranceSec = TOLERANCE_SECONDS,
): boolean {
  const parsed = signatures(header);
  if (parsed === undefined) return false;
  if (Math.abs(nowSec - parsed.t) > toleranceSec) return false;
  const expected = hmacSha256(secret, utf8(`${parsed.t}.${rawBody}`));
  return parsed.macs.some((mac) => equal(mac, expected));
}
