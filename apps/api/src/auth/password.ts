/*
 * Password hashing: argon2id, with the parameters OWASP gives for it (19 MiB of memory, 2 passes,
 * 1 lane). The database holds only what `hashPassword` returns; a CHECK on `users.password_hash`
 * refuses anything that is not an argon2id hash.
 */
import argon2 from "argon2";

export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456, // KiB
  timeCost: 2,
  parallelism: 1,
} as const;

/** The encoded hash, starting `$argon2id$`, with its own random salt. */
export function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

/**
 * Whether `password` is the one that was hashed. False, never an error, for a wrong password and
 * for a stored value that is not an argon2id hash.
 */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  if (!hash.startsWith("$argon2id$")) return false;
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/**
 * Whether a stored hash was made with other parameters than today's, so that it should be made
 * again from the password at the next successful sign-in.
 */
export function needsRehash(hash: string): boolean {
  if (!hash.startsWith("$argon2id$")) return true;
  try {
    return argon2.needsRehash(hash, ARGON2_OPTIONS);
  } catch {
    return true;
  }
}
