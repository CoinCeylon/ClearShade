/*
 * Officer passwords: argon2id and nothing else (#30; OWASP's first choice for password storage).
 *
 * A hash is argon2's own encoded string, which carries its parameters and salt. `verifyPassword`
 * refuses any hash that is not argon2id, so a row written with a weaker scheme can never sign in.
 */
import argon2 from "argon2";

/** OWASP's minimum for argon2id: 19 MiB of memory, 2 passes, 1 lane. */
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const hashPassword = (password: string): Promise<string> => argon2.hash(password, ARGON2_OPTIONS);

/** True only for an argon2id hash of exactly this password. Never throws. */
export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  if (!hash.startsWith("$argon2id$")) return false;
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** Whether a stored hash was made with weaker parameters than today's and should be replaced. */
export const needsRehash = (hash: string): boolean => argon2.needsRehash(hash, ARGON2_OPTIONS);
