import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { ROOT } from "./env.js";
import { gitIgnores } from "./keys.js";

/*
 * Midnight wallet seeds, one per party, in .keys/<party>/midnight-wallet.seed (#11).
 * A seed is 32 random bytes, hex-encoded. Nothing here prints or logs a seed.
 * This file imports no wallet SDK, so it can be tested offline.
 */

export const PARTIES = ["bank-a", "bank-b", "bank-c", "consortium"] as const;
export type Party = (typeof PARTIES)[number];

export function parseParty(value: string | undefined): Party {
  if (value === undefined) throw new Error(`--party is required: one of ${PARTIES.join(", ")}`);
  if (!(PARTIES as readonly string[]).includes(value))
    throw new Error(`--party must be one of ${PARTIES.join(", ")}, not "${value}"`);
  return value as Party;
}

const SEED_FILE = "midnight-wallet.seed";

/** Relative to the repository root, as git check-ignore wants it. */
export const seedRelativePath = (party: Party) => `.keys/${party}/${SEED_FILE}`;

export const seedPath = (party: Party, root = ROOT) => resolve(root, seedRelativePath(party));

/** Where the synced wallet state of a party is kept, so the next run does not sync from scratch. */
export const walletStateDir = (party: Party, root = ROOT) => resolve(root, ".keys", party, "wallet-state");

export const hasSeed = (party: Party, root = ROOT) => existsSync(seedPath(party, root));

/**
 * Writes a new random seed for `party` with mode 0600 and returns its path. Refuses when the
 * file exists (the `wx` flag fails instead of overwriting) or when git would not ignore it.
 */
export function writeNewSeed(
  party: Party,
  root = ROOT,
  isIgnored: (relativePath: string) => boolean = gitIgnores,
): string {
  const relative = seedRelativePath(party);
  if (!isIgnored(relative))
    throw new Error(
      `${relative} is not git-ignored, so no seed is written. Add ".keys/" to .gitignore first.`,
    );
  const path = seedPath(party, root);
  if (existsSync(path))
    throw new Error(
      `${relative} already exists; a seed is never overwritten. Delete it yourself to replace it.`,
    );
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  return path;
}

/** The hex seed of `party`. The error never quotes the file's content. */
export function readSeed(party: Party, root = ROOT): string {
  const path = seedPath(party, root);
  if (!existsSync(path))
    throw new Error(`no Midnight seed for ${party}: run \`pnpm midnight:wallet new --party ${party}\` first`);
  const seed = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error(`${seedRelativePath(party)} is not a 32-byte hex seed`);
  return seed;
}
