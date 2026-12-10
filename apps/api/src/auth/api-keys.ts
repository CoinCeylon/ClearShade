/*
 * API keys for systems (bank nodes, the carrier simulator): `cs_test_` and 32 random bytes in
 * base64url. A key is shown once, when it is made. The database holds its SHA-256 and its first
 * 12 characters, which are enough to tell keys apart on screen and not enough to use one.
 *
 * Test networks only: there is no way here to make a `cs_live_` key.
 */
import { randomBytes } from "node:crypto";

import { hex, sha256, utf8 } from "@clearshade/shared";

export const API_KEY_PREFIX = "cs_test_";
export const API_KEY_DISPLAY_LENGTH = 12;

const KEY_BYTES = 32;

export type NewApiKey = {
  /** The key itself. Give it to its owner once and do not keep it. */
  key: string;
  /** What to show in lists. */
  prefix: string;
  /** What to store. */
  hash: string;
};

/** Where random bytes come from. Tests pass a fixed source; nothing else should. */
export type RandomBytes = (size: number) => Uint8Array;

export function newApiKey(random: RandomBytes = randomBytes): NewApiKey {
  const bytes = random(KEY_BYTES);
  if (bytes.length !== KEY_BYTES) throw new RangeError(`an API key needs ${KEY_BYTES} random bytes`);
  const key = API_KEY_PREFIX + Buffer.from(bytes).toString("base64url");
  return { key, prefix: key.slice(0, API_KEY_DISPLAY_LENGTH), hash: hashApiKey(key) };
}

/** SHA-256 of the key, as lower-case hex: the only form of a key the database holds. */
export function hashApiKey(key: string): string {
  return hex(sha256(utf8(key)));
}
