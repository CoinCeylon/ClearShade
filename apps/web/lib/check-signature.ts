import { blake2b256, canonicalJson, fromHex, hex, utf8 } from "@clearshade/shared";

/*
 * Checks a report's hash and signature in the browser, with nothing but the report itself, the
 * hash, the signature and a public key (#42):
 *
 *   reportHash = blake2b-256( RFC 8785 canonical JSON of the report )
 *   signature  = Ed25519 signature over the 32 bytes of reportHash
 *
 * The hash is worked out with the shared helpers the checker itself uses. The signature is checked
 * by the browser's own cryptography. No request is made.
 *
 * What this proves: the report on the screen is the one that key signed. It does not prove whose
 * key it is. That is why the page also compares the key with the one this site publishes, and why
 * a bank compares it with the key in its own configuration.
 */

export type SignatureVerdict =
  /** The report hashes to `reportHash` and the signature over it is the key's. */
  | { state: "valid" }
  /** The report on the screen is not the one that was hashed. */
  | { state: "hash-mismatch"; computed: string | null }
  /** The hash matches but the signature is not this key's signature over it. */
  | { state: "invalid" }
  /** This browser cannot check Ed25519 signatures. The hash was still compared, and matched. */
  | { state: "unsupported" };

export type SignedReport = {
  /** The report exactly as the API sent it. */
  report: unknown;
  reportHash: string;
  signature: string;
  publicKey: string;
};

/** blake2b-256 of the report's canonical JSON, in hexadecimal; null for a value that has no canonical form. */
export function hashReport(report: unknown): string | null {
  try {
    return hex(blake2b256(utf8(canonicalJson(report))));
  } catch {
    return null;
  }
}

export async function verifyReport(signed: SignedReport): Promise<SignatureVerdict> {
  const computed = hashReport(signed.report);
  if (computed === null || computed !== signed.reportHash.toLowerCase())
    return { state: "hash-mismatch", computed };

  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (!subtle) return { state: "unsupported" };

  let key: CryptoKey;
  try {
    // A copy with its own buffer: the browser takes the bytes as they are at this moment.
    key = await subtle.importKey(
      "raw",
      new Uint8Array(fromHex(signed.publicKey)),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
  } catch (error) {
    // A browser without Ed25519 says so here. Anything else is a key that is not a key.
    const unsupported = error instanceof DOMException && error.name === "NotSupportedError";
    return { state: unsupported ? "unsupported" : "invalid" };
  }
  try {
    const ok = await subtle.verify(
      { name: "Ed25519" },
      key,
      new Uint8Array(fromHex(signed.signature)),
      new Uint8Array(fromHex(computed)),
    );
    return { state: ok ? "valid" : "invalid" };
  } catch {
    return { state: "invalid" };
  }
}
