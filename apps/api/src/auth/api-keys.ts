/*
 * API keys for systems (bank nodes, the carrier simulator): `cs_test_` and 32 random bytes in
 * base64url. A key is shown once, when it is made. The database holds its SHA-256 and its first
 * 12 characters, which are enough to tell keys apart on screen and not enough to use one.
 *
 * Test networks only: there is no way here to make a `cs_live_` key.
 */
import { randomBytes } from "node:crypto";

import { hex, sha256, utf8 } from "@clearshade/shared";
import { and, eq, isNull, lt, or } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { apiKeys } from "../db/schema.js";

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

export type ApiKeyRole = (typeof apiKeys.$inferSelect)["role"];

const KEY_FORMAT = /^cs_test_[A-Za-z0-9_-]{43}$/;

/** Whether a bearer token has the shape of a key made here. A `cs_live_` key never does. */
export const looksLikeApiKey = (token: string): boolean => KEY_FORMAT.test(token);

export type LiveApiKey = { id: string; organisationId: string; role: ApiKeyRole; scopes: string[] };

/**
 * The key's record, found by its hash, or undefined for a key that is unknown, revoked or expired.
 * The caller answers all three the same way.
 */
export async function findApiKey(db: Db, key: string, now: Date): Promise<LiveApiKey | undefined> {
  const [row] = await db
    .select({
      id: apiKeys.id,
      organisationId: apiKeys.organisationId,
      role: apiKeys.role,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      revokedAt: apiKeys.revokedAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.keyHash, hashApiKey(key)));
  if (row === undefined || row.revokedAt !== null) return undefined;
  if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) return undefined;
  return { id: row.id, organisationId: row.organisationId, role: row.role, scopes: row.scopes };
}

/** `last_used_at` is written at most this often per key. */
export const API_KEY_TOUCH_MS = 60 * 1000;

/** Records that a key was used, at most once a minute: one conditional UPDATE, no read first. */
export async function touchApiKey(db: Db, id: string, now: Date): Promise<void> {
  const before = new Date(now.getTime() - API_KEY_TOUCH_MS);
  await db
    .update(apiKeys)
    .set({ lastUsedAt: now })
    .where(and(eq(apiKeys.id, id), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, before))));
}
