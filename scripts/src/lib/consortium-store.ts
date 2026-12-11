import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { ROOT } from "./env.js";

/*
 * Where the consortium's tooling keeps the Midnight private state of a deployment that must be
 * maintained (#27, Preview): an encrypted store in .data/consortium/midnight-private-state,
 * under a password in .keys/consortium/private-state-password. Git ignores both.
 *
 * The store holds the signing key of the contract deployed from it, and nothing else holds
 * that key: back the folder and the password up with the consortium's other keys. The local
 * network needs neither; its chain is thrown away, and so is its store.
 *
 * This file imports no SDK, so it is tested offline. The password is never printed, and no
 * error quotes it.
 */

export const CONSORTIUM_STATE_DIR = ".data/consortium/midnight-private-state";
export const CONSORTIUM_PASSWORD_FILE = ".keys/consortium/private-state-password";

/** Reads the store's password. Throws, naming the file, when it is missing, open to others or too weak. */
export function readStorePassword(root = ROOT): string {
  const path = resolve(root, CONSORTIUM_PASSWORD_FILE);
  if (!existsSync(path))
    throw new Error(
      `no ${CONSORTIUM_PASSWORD_FILE}: write a password of at least 16 characters there, readable by you only ` +
        `(for example \`openssl rand -base64 24 > ${CONSORTIUM_PASSWORD_FILE} && chmod 600 ${CONSORTIUM_PASSWORD_FILE}\`), ` +
        `and back it up: without it the private-state store cannot be opened again`,
    );
  if ((statSync(path).mode & 0o077) !== 0)
    throw new Error(`${CONSORTIUM_PASSWORD_FILE} can be read by others: chmod 600 it first`);
  const password = readFileSync(path, "utf8").trim();
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((kind) => kind.test(password)).length;
  if (password.length < 16 || classes < 3)
    throw new Error(
      `${CONSORTIUM_PASSWORD_FILE} must hold at least 16 characters of at least 3 kinds ` +
        `(lower case, upper case, digits, others)`,
    );
  return password;
}

/** The consortium's private-state store, as `@clearshade/midnight/midnight-js` takes it. */
export function consortiumStore(root = ROOT): { directory: string; password: () => string } {
  // Read now, so that a missing or weak password stops the run before a wallet is opened.
  const password = readStorePassword(root);
  return { directory: resolve(root, CONSORTIUM_STATE_DIR), password: () => password };
}
