/*
 * Creates the root of a bank's one-time pledge keys (#30, step 3): 32 random bytes, as hex, in
 * SECRETS_DIR/one-time-root.seed, readable by its owner only.
 *
 * It never overwrites: every one-time key the bank has ever used derives from this file, so a
 * new root would orphan every pledge made under the old one. It writes only where git ignores
 * the file. It prints the path and never the content. Back the file up with the bank's keys.
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { SECRET_FILES } from "../secrets.js";

export class KeysInitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeysInitError";
  }
}

/** Whether git ignores `path`. False when the folder is not in a git repository at all. */
export function isGitIgnored(path: string): boolean {
  let folder = dirname(path);
  while (!existsSync(folder) && dirname(folder) !== folder) folder = dirname(folder);
  try {
    execFileSync("git", ["check-ignore", "-q", path], { cwd: folder, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export type InitOptions = {
  secretsDir: string;
  /** Where the 32 bytes come from. Tests pass a fixed, labelled test value. */
  random?: (bytes: number) => Buffer;
  isIgnored?: (path: string) => boolean;
};

/** Writes the root file and returns its path. Throws if it exists or would not be ignored by git. */
export function initOneTimeRoot(options: InitOptions): string {
  const path = resolve(join(options.secretsDir, SECRET_FILES.oneTimeRoot));
  if (existsSync(path))
    throw new KeysInitError(
      `${path} already exists and was left as it is. Every one-time key this bank has used derives from it.`,
    );
  if (!(options.isIgnored ?? isGitIgnored)(path))
    throw new KeysInitError(
      `${path} is not ignored by git. Nothing was written: a key file must never be committable.`,
    );

  const root = (options.random ?? randomBytes)(32);
  if (root.length !== 32) throw new KeysInitError("the random source did not give 32 bytes");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // `wx`: fails if the file appeared since the check above, so two runs cannot both write.
  writeFileSync(path, `${root.toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  // The mode given at creation is cut by the process's umask, never widened; set it exactly.
  chmodSync(path, 0o600);
  return path;
}
