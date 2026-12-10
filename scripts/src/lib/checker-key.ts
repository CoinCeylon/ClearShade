import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { hex } from "@clearshade/shared";
import { ed25519 } from "@noble/curves/ed25519.js";

import { ROOT } from "./env.js";
import { gitIgnores } from "./keys.js";

/*
 * The AI checker's signing key (#42, DESIGN §12.2): an Ed25519 seed of 32 random bytes, hex-encoded,
 * in .keys/checker/checker-ed25519.seed. Nothing here prints or logs the seed; only the public key
 * leaves this file.
 */

/** Relative to the repository root, as git check-ignore wants it. */
export const CHECKER_SEED_RELATIVE = ".keys/checker/checker-ed25519.seed";

export const checkerSeedPath = (root = ROOT) => resolve(root, CHECKER_SEED_RELATIVE);

export const hasCheckerSeed = (root = ROOT) => existsSync(checkerSeedPath(root));

const publicKeyOf = (seed: Uint8Array) => hex(ed25519.getPublicKey(seed));

/**
 * Writes a new random seed with mode 0600 and returns the public key. Refuses when the file exists
 * (the `wx` flag fails instead of overwriting), when git would not ignore it, or when the random
 * source gives something that is not 32 bytes of varied content.
 */
export function writeNewCheckerSeed(
  root = ROOT,
  isIgnored: (relativePath: string) => boolean = gitIgnores,
  random: (size: number) => Uint8Array = randomBytes,
): { path: string; publicKey: string } {
  if (!isIgnored(CHECKER_SEED_RELATIVE))
    throw new Error(
      `${CHECKER_SEED_RELATIVE} is not git-ignored, so no key is written. Add ".keys/" to .gitignore first.`,
    );
  const path = checkerSeedPath(root);
  if (existsSync(path))
    throw new Error(
      `${CHECKER_SEED_RELATIVE} already exists; a key is never overwritten. Delete it yourself to replace it.`,
    );
  const seed = Uint8Array.from(random(32));
  if (seed.length !== 32 || seed.every((byte) => byte === seed[0]))
    throw new Error("the random source did not give 32 random bytes, so no key is written");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${hex(seed)}\n`, { flag: "wx", mode: 0o600 });
  return { path, publicKey: publicKeyOf(seed) };
}

/** The public key of the stored seed. The error never quotes the file's content. */
export function readCheckerPublicKey(root = ROOT): string {
  const path = checkerSeedPath(root);
  if (!existsSync(path)) throw new Error("no checker key yet: run `pnpm checker:key` first");
  const seed = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error(`${CHECKER_SEED_RELATIVE} is not a 32-byte hex seed`);
  return publicKeyOf(Uint8Array.from(Buffer.from(seed, "hex")));
}

/** What the developer does next. Names the settings and the file; never holds the seed. */
export function checkerKeyInstructions(publicKey: string): string[] {
  return [
    `Checker public key (Ed25519): ${publicKey}`,
    "",
    `The secret seed is in ${CHECKER_SEED_RELATIVE} (git-ignored, mode 600). It was not printed.`,
    "Next:",
    `  1. Copy the one line of that file into .env as CHECKER_ED25519_SECRET=<the 64 hexadecimal characters>.`,
    `  2. Give each bank node the public key above as CHECKER_PUBLIC_KEY. A bank pins it in its own`,
    "     configuration and never fetches it from the platform.",
    `  3. Set NEXT_PUBLIC_CHECKER_PUBLIC_KEY to the public key above for the web app's verify page.`,
    "Never commit the seed, never paste it into a chat or an issue, and never reuse it outside test networks.",
  ];
}
