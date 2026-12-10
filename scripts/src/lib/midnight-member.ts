import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { ROOT } from "./env.js";
import { gitIgnores } from "./keys.js";
import { PARTIES, type Party, parseParty } from "./midnight-seed.js";

/*
 * The secrets behind the financing_registry contract (#12, DESIGN §12.2), one file per party:
 *
 *   .keys/<bank>/member-secret.hex        a bank's member secret: its membership proof and the
 *                                         source of its audit tag
 *   .keys/consortium/admin-secret.hex     the admin secret behind admin_commitment
 *
 * A secret is 32 random bytes, hex-encoded. Nothing here prints or logs one, and no error
 * quotes a file's content. This file imports no Midnight SDK, so it is tested offline.
 */

export type SecretKind = "member" | "admin";

/** The consortium administers the registry; every other party is a member bank. */
export const secretKind = (party: Party): SecretKind => (party === "consortium" ? "admin" : "member");

const FILES: Record<SecretKind, string> = { member: "member-secret.hex", admin: "admin-secret.hex" };

/** Relative to the repository root, as git check-ignore wants it. */
export const secretRelativePath = (party: Party) => `.keys/${party}/${FILES[secretKind(party)]}`;

export const secretPath = (party: Party, root = ROOT) => resolve(root, secretRelativePath(party));

export const hasSecret = (party: Party, root = ROOT) => existsSync(secretPath(party, root));

/**
 * Writes a new random secret for `party` with mode 0600 and returns its path. Refuses when the
 * file exists (the `wx` flag fails instead of overwriting) or when git would not ignore it.
 */
export function writeNewSecret(
  party: Party,
  root = ROOT,
  isIgnored: (relativePath: string) => boolean = gitIgnores,
): string {
  const relative = secretRelativePath(party);
  if (!isIgnored(relative))
    throw new Error(
      `${relative} is not git-ignored, so no secret is written. Add ".keys/" to .gitignore first.`,
    );
  const path = secretPath(party, root);
  if (existsSync(path))
    throw new Error(
      `${relative} already exists; a secret is never overwritten. A new member secret would be a new ` +
        `member leaf, and a new admin secret could not administer the deployed contract.`,
    );
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  return path;
}

/** The 32 bytes of the secret of `party`. The error never quotes the file's content. */
export function readSecret(party: Party, root = ROOT): Uint8Array {
  const path = secretPath(party, root);
  if (!existsSync(path))
    throw new Error(
      `no ${secretKind(party)} secret for ${party}: run \`pnpm midnight:member gen --party ${party}\` first`,
    );
  const hex = readFileSync(path, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(hex))
    throw new Error(`${secretRelativePath(party)} is not a 32-byte hex secret`);
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

export const MEMBER_USAGE = [
  "usage: pnpm midnight:member gen --party <party>",
  `  parties: ${PARTIES.join(", ")} (consortium: the admin secret; a bank: its member secret)`,
].join("\n");

/**
 * `pnpm midnight:member gen --party <party>`: writes the secret of one party and says where.
 * Returns the path. The lines given to `log` never hold the secret.
 */
export function memberCommand(
  args: readonly string[],
  options: {
    root?: string;
    isIgnored?: (relativePath: string) => boolean;
    log?: (line: string) => void;
  } = {},
): string {
  const { positionals, values } = parseArgs({
    args: args.filter((arg) => arg !== "--"),
    options: { party: { type: "string" } },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length !== 1 || positionals[0] !== "gen") throw new Error(MEMBER_USAGE);

  const root = options.root ?? ROOT;
  const log = options.log ?? (() => undefined);
  const party = parseParty(values.party);
  const path = writeNewSecret(party, root, options.isIgnored ?? gitIgnores);
  const what = secretKind(party) === "admin" ? "the registry admin secret" : `a member secret for ${party}`;
  log(`Wrote ${what} to ${relative(root, path)} (mode 0600, git-ignored).`);
  log("Back it up with the other keys. It is never printed, and never leaves this machine.");
  return path;
}
