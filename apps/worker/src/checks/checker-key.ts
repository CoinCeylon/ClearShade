/**
 * The checker's Ed25519 key (DESIGN §12.2). It signs report hashes and nothing else.
 *
 * The 32-byte seed comes from configuration when the worker starts. It is never generated here, never
 * written, and has no way out of this class: it is a private field, the object prints and serialises as
 * its public key, and every error message names the setting without its value.
 */
import { assertLength, fromHex, hex } from "@clearshade/shared";
import { ed25519 } from "@noble/curves/ed25519.js";

/** The setting that holds the seed: 32 bytes as 64 hexadecimal characters. */
export const CHECKER_SECRET_ENV = "CHECKER_ED25519_SECRET";

export class CheckerKeyConfigError extends Error {
  override readonly name = "CheckerKeyConfigError";
}

export class CheckerKey {
  readonly #seed: Uint8Array;
  /** The 32-byte public key. */
  readonly publicKey: Uint8Array;
  /** The public key in lower-case hex. */
  readonly publicKeyHex: string;

  private constructor(seed: Uint8Array) {
    this.#seed = Uint8Array.from(seed);
    this.publicKey = ed25519.getPublicKey(this.#seed);
    this.publicKeyHex = hex(this.publicKey);
  }

  /** A key from its 32-byte seed. The bytes are copied. */
  static fromSeed(seed: Uint8Array): CheckerKey {
    assertLength("checker seed", seed, 32);
    return new CheckerKey(seed);
  }

  /** Signs a 32-byte report hash. Refuses any other message, so the key cannot sign arbitrary data. */
  sign(reportHash: Uint8Array): Uint8Array {
    assertLength("reportHash", reportHash, 32);
    return ed25519.sign(reportHash, this.#seed);
  }

  toJSON(): { algorithm: "Ed25519"; publicKey: string } {
    return { algorithm: "Ed25519", publicKey: this.publicKeyHex };
  }

  toString(): string {
    return `CheckerKey(${this.publicKeyHex})`;
  }

  /** What `console.log` and `util.inspect` show. */
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

/**
 * Reads the checker key from the environment (or any record of settings). Throws `CheckerKeyConfigError`
 * if the setting is missing, is not 64 hexadecimal characters, or is a placeholder whose bytes are all
 * the same. The messages never contain the value.
 */
export function loadCheckerKey(env: Readonly<Record<string, string | undefined>>): CheckerKey {
  const value = env[CHECKER_SECRET_ENV];
  if (value === undefined || value === "")
    throw new CheckerKeyConfigError(`${CHECKER_SECRET_ENV} is not set`);
  if (!/^[0-9a-fA-F]{64}$/.test(value))
    throw new CheckerKeyConfigError(
      `${CHECKER_SECRET_ENV} must be 64 hexadecimal characters (a 32-byte seed)`,
    );
  const seed = fromHex(value);
  if (seed.every((byte) => byte === seed[0]))
    throw new CheckerKeyConfigError(
      `${CHECKER_SECRET_ENV} is a placeholder (every byte is the same). Create a key with pnpm checker:key`,
    );
  return CheckerKey.fromSeed(seed);
}
