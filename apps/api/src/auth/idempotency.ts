/*
 * Idempotency keys (DESIGN §8.1): a POST that builds, signs or submits a transaction can be sent
 * again without doing the work twice.
 *
 * A route opts in with `config: { idempotent: true }`. Its caller sends `Idempotency-Key` (1 to
 * 255 printable ASCII characters), and for 24 hours that key, for that caller, means that request:
 *
 *   no key                               400 idempotency-key-required
 *   the key again, the same request      the first answer again, with `Idempotent-Replayed: true`
 *   the key again, a different request   422 idempotency-key-reused
 *   the key while the first still runs   409 idempotency-request-in-progress
 *
 * "The same request" is the SHA-256 of the canonical JSON of its method, route, path parameters,
 * query and body. "That caller" is the person for a session and the organisation for an API key,
 * so one caller's key means nothing in another's hands.
 *
 * Answers with status 2xx and 4xx are kept. After a 5xx the key is forgotten, so the caller can
 * try again. Rows are removed 24 hours after they were made.
 */
import { canonicalJson, hex, sha256, utf8 } from "@clearshade/shared";
import { and, eq, lte, or } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { idempotencyKeys } from "../db/schema.js";
import { ProblemError } from "../errors.js";

export const IDEMPOTENCY_HEADER = "idempotency-key";
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const REPLAYED_HEADER = "idempotent-replayed";

const KEY_FORMAT = /^[\x20-\x7e]{1,255}$/;

/** The key from the header, or a problem: 400 if it is missing, 400 if it is not a usable key. */
export function readIdempotencyKey(header: string | string[] | undefined): string {
  if (header === undefined || header === "") throw new ProblemError("idempotency-key-required");
  if (typeof header !== "string" || !KEY_FORMAT.test(header))
    throw new ProblemError("validation-error", {
      errors: [{ path: IDEMPOTENCY_HEADER, message: "1 to 255 printable ASCII characters" }],
    });
  return header;
}

export type RequestShape = { method: string; route: string; params: unknown; query: unknown; body: unknown };

/** SHA-256 of the canonical JSON of what the request asks for. */
export function requestHash(shape: RequestShape): string {
  // Through JSON first: it drops what JSON cannot say (undefined) and makes every object plain.
  const plain = JSON.parse(
    JSON.stringify({
      method: shape.method,
      route: shape.route,
      params: shape.params ?? null,
      query: shape.query ?? null,
      body: shape.body ?? null,
    }),
  ) as unknown;
  return hex(sha256(utf8(canonicalJson(plain))));
}

export type Claim =
  /** This request is the first with the key: run the handler, then call `complete` or `release`. */
  | { outcome: "owned" }
  /** The same request was answered before: send this again. */
  | { outcome: "replay"; status: number; body: unknown };

export type ClaimInput = {
  principal: string;
  key: string;
  method: string;
  route: string;
  hash: string;
  now: Date;
};

/**
 * Claims a key for a request. One INSERT decides who is first, so two requests that arrive together
 * cannot both win.
 */
export async function claimIdempotencyKey(db: Db, input: ClaimInput): Promise<Claim> {
  const mine = and(eq(idempotencyKeys.principal, input.principal), eq(idempotencyKeys.key, input.key));
  // A key older than 24 hours is free again.
  await db.delete(idempotencyKeys).where(and(mine, lte(idempotencyKeys.expiresAt, input.now)));

  const inserted = await db
    .insert(idempotencyKeys)
    .values({
      principal: input.principal,
      key: input.key,
      method: input.method,
      route: input.route,
      requestHash: input.hash,
      state: "in_progress",
      expiresAt: new Date(input.now.getTime() + IDEMPOTENCY_TTL_MS),
      createdAt: input.now,
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });
  if (inserted.length === 1) return { outcome: "owned" };

  const [row] = await db
    .select({
      requestHash: idempotencyKeys.requestHash,
      state: idempotencyKeys.state,
      responseStatus: idempotencyKeys.responseStatus,
      responseBody: idempotencyKeys.responseBody,
    })
    .from(idempotencyKeys)
    .where(mine);
  // Removed between the two statements (the first request failed with a 5xx): the caller may retry.
  if (row === undefined) throw new ProblemError("idempotency-request-in-progress");
  if (row.requestHash !== input.hash) throw new ProblemError("idempotency-key-reused");
  if (row.state === "in_progress" || row.responseStatus === null)
    throw new ProblemError("idempotency-request-in-progress");
  return { outcome: "replay", status: row.responseStatus, body: row.responseBody };
}

/** Keeps the answer of the request that owns the key. */
export async function completeIdempotencyKey(
  db: Db,
  owner: { principal: string; key: string },
  response: { status: number; body: unknown },
): Promise<void> {
  await db
    .update(idempotencyKeys)
    .set({ state: "completed", responseStatus: response.status, responseBody: response.body ?? null })
    .where(and(eq(idempotencyKeys.principal, owner.principal), eq(idempotencyKeys.key, owner.key)));
}

/** Forgets a key whose request failed on our side, so that it can be sent again. */
export async function releaseIdempotencyKey(
  db: Db,
  owner: { principal: string; key: string },
): Promise<void> {
  await db
    .delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.principal, owner.principal), eq(idempotencyKeys.key, owner.key)));
}

/**
 * Removes rows older than 24 hours. With `abandoned`, also rows still marked in progress: at
 * start-up of the only API instance, such a row belongs to a request that died with the process.
 */
export async function deleteExpiredIdempotencyKeys(
  db: Db,
  now: Date,
  options: { abandoned?: boolean } = {},
): Promise<void> {
  const expired = lte(idempotencyKeys.expiresAt, now);
  await db
    .delete(idempotencyKeys)
    .where(options.abandoned === true ? or(expired, eq(idempotencyKeys.state, "in_progress")) : expired);
}
