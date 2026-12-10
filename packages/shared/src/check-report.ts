/**
 * Hashing and verifying a signed AI check report (DESIGN §10.1 step 6, §10.4; issue #42).
 *
 *   canonical  = RFC 8785 canonical JSON of the report
 *   reportHash = blake2b-256(UTF-8 of canonical)          the 32 bytes of `Pledge.report_hash`
 *   signature  = Ed25519 signature over those 32 bytes     by the checker's key
 *
 * Bank nodes and the report page verify with `verifyCheckReport`. The public key is the caller's own
 * pinned copy: nothing here fetches one.
 */
import { ed25519 } from "@noble/curves/ed25519.js";

import { bytesEqual, fromHex, utf8 } from "./bytes.js";
import { canonicalJson } from "./canonical-json.js";
import { blake2b256 } from "./hash.js";
import { CheckReport } from "./schemas/check-report.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;

/** The report's canonical text. Throws if the value is not a `CheckReport`. */
export function canonicalCheckReport(report: CheckReport): string {
  return canonicalJson(CheckReport.parse(report));
}

/** blake2b-256 of the report's canonical text: 32 bytes. Throws if the value is not a `CheckReport`. */
export function hashCheckReport(report: CheckReport): Uint8Array {
  return blake2b256(utf8(canonicalCheckReport(report)));
}

/** A report as it is stored and shared: the canonical text, with the hash and signature in lower-case hex. */
export type SignedCheckReport = {
  canonical: string;
  reportHash: string;
  signature: string;
};

export type CheckReportRefusal =
  /** The text is not JSON, or not a `CheckReport`. */
  | "malformed-report"
  /** The text is a report but not in canonical form, so it is not the text that was hashed. */
  | "not-canonical"
  /** `reportHash` is not 32 bytes of lower-case hex, or is not the hash of the text. */
  | "hash-mismatch"
  /** The public key is not 32 bytes. */
  | "bad-public-key"
  /** The signature is not 64 bytes of lower-case hex, or is not this key's signature over the hash. */
  | "bad-signature";

export type CheckReportVerdict =
  { ok: true; report: CheckReport } | { ok: false; reason: CheckReportRefusal };

const refuse = (reason: CheckReportRefusal): CheckReportVerdict => ({ ok: false, reason });

/**
 * Verifies a signed report against a public key the caller already trusts (32 bytes, or lower-case hex).
 *
 * Re-parses the text, checks it is exactly the canonical form of a `CheckReport`, recomputes the hash,
 * compares it, and verifies the signature under strict RFC 8032 rules. Any change of one byte to the
 * text, the hash or the signature is refused. Never throws: the answer is the parsed report or a reason.
 */
export function verifyCheckReport(
  signed: SignedCheckReport,
  publicKey: Uint8Array | string,
): CheckReportVerdict {
  if (typeof signed.canonical !== "string") return refuse("malformed-report");

  let value: unknown;
  try {
    value = JSON.parse(signed.canonical);
  } catch {
    return refuse("malformed-report");
  }
  const parsed = CheckReport.safeParse(value);
  if (!parsed.success) return refuse("malformed-report");

  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    return refuse("malformed-report");
  }
  if (canonical !== signed.canonical) return refuse("not-canonical");

  if (typeof signed.reportHash !== "string" || !HEX_32.test(signed.reportHash))
    return refuse("hash-mismatch");
  const hash = blake2b256(utf8(canonical));
  if (!bytesEqual(hash, fromHex(signed.reportHash))) return refuse("hash-mismatch");

  let key: Uint8Array;
  if (typeof publicKey === "string") {
    if (!HEX_32.test(publicKey)) return refuse("bad-public-key");
    key = fromHex(publicKey);
  } else if (publicKey instanceof Uint8Array && publicKey.length === 32) {
    key = publicKey;
  } else {
    return refuse("bad-public-key");
  }

  if (typeof signed.signature !== "string" || !HEX_64.test(signed.signature)) return refuse("bad-signature");
  try {
    // zip215: false is strict RFC 8032 verification: one accepted encoding per signature.
    if (!ed25519.verify(fromHex(signed.signature), hash, key, { zip215: false }))
      return refuse("bad-signature");
  } catch {
    return refuse("bad-signature");
  }
  return { ok: true, report: parsed.data };
}
