/*
 * Sessions: who is signed in.
 *
 * The browser holds a random token in an httpOnly cookie, which page scripts cannot read. The
 * database holds only the SHA-256 of that token, so reading the `sessions` table does not let
 * anyone sign in. A session ends 8 hours after sign-in, after 2 hours without a request, at
 * sign-out, or when its user is disabled.
 */
import { randomBytes } from "node:crypto";

import { hex, sha256, utf8 } from "@clearshade/shared";
import { and, eq, isNull, lt, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { memberships, organisations, sessions, users } from "../db/schema.js";
import type { RandomBytes } from "./api-keys.js";

export const SESSION_COOKIE = "cs_session";
export const SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
/** `last_seen_at` is written at most this often, so a busy page does not write on every request. */
export const SESSION_TOUCH_MS = 60 * 1000;

const TOKEN_BYTES = 32;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const USER_AGENT_MAX = 256;

export const hashSessionToken = (token: string): string => hex(sha256(utf8(token)));

/** The cookie's attributes. No `Domain`, so the cookie goes back to this host only. */
export function sessionCookieOptions(secure: boolean) {
  return { httpOnly: true, secure, sameSite: "strict", path: "/" } as const;
}

export type NewSession = { id: string; token: string; expiresAt: Date };

export async function createSession(
  db: Db,
  input: {
    userId: string;
    organisationId: string;
    role: (typeof sessions.$inferInsert)["role"];
    ip: string | undefined;
    userAgent: string | undefined;
    now: Date;
    random?: RandomBytes;
  },
): Promise<NewSession> {
  const bytes = (input.random ?? randomBytes)(TOKEN_BYTES);
  if (bytes.length !== TOKEN_BYTES) throw new RangeError(`a session token needs ${TOKEN_BYTES} random bytes`);
  const token = Buffer.from(bytes).toString("base64url");
  const expiresAt = new Date(input.now.getTime() + SESSION_ABSOLUTE_MS);
  const [row] = await db
    .insert(sessions)
    .values({
      tokenHash: hashSessionToken(token),
      userId: input.userId,
      organisationId: input.organisationId,
      role: input.role,
      expiresAt,
      lastSeenAt: input.now,
      ip: input.ip ?? null,
      userAgent: input.userAgent?.slice(0, USER_AGENT_MAX) ?? null,
      createdAt: input.now,
    })
    .returning({ id: sessions.id });
  if (row === undefined) throw new Error("the session was not stored");
  return { id: row.id, token, expiresAt };
}

export type LiveSession = {
  id: string;
  userId: string;
  organisationId: string;
  role: (typeof sessions.$inferSelect)["role"];
  orgAdmin: boolean;
  user: { id: string; name: string; email: string };
  organisation: { id: string; name: string };
};

/**
 * The live session for a cookie value, or undefined: for a value that is not a token, an unknown
 * one, a revoked or expired session, an idle one, a disabled user, or a user who is no longer a
 * member of the organisation. Every one of these looks the same to the caller.
 */
export async function findSession(db: Db, token: unknown, now: Date): Promise<LiveSession | undefined> {
  if (typeof token !== "string" || !TOKEN_FORMAT.test(token)) return undefined;
  const [row] = await db
    .select({
      id: sessions.id,
      userId: sessions.userId,
      organisationId: sessions.organisationId,
      role: sessions.role,
      expiresAt: sessions.expiresAt,
      lastSeenAt: sessions.lastSeenAt,
      revokedAt: sessions.revokedAt,
      disabledAt: users.disabledAt,
      userName: users.displayName,
      userEmail: users.email,
      organisationName: organisations.name,
      orgAdmin: memberships.isOrgAdmin,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(organisations, eq(organisations.id, sessions.organisationId))
    .innerJoin(
      memberships,
      and(eq(memberships.userId, sessions.userId), eq(memberships.organisationId, sessions.organisationId)),
    )
    .where(eq(sessions.tokenHash, hashSessionToken(token)));
  if (row === undefined) return undefined;
  if (row.revokedAt !== null || row.disabledAt !== null) return undefined;
  if (row.expiresAt.getTime() <= now.getTime()) return undefined;
  const lastSeen = row.lastSeenAt ?? row.expiresAt;
  if (lastSeen.getTime() + SESSION_IDLE_MS <= now.getTime()) return undefined;

  if (lastSeen.getTime() + SESSION_TOUCH_MS <= now.getTime())
    await db
      .update(sessions)
      .set({ lastSeenAt: now })
      .where(and(eq(sessions.id, row.id), lt(sessions.lastSeenAt, now)));

  return {
    id: row.id,
    userId: row.userId,
    organisationId: row.organisationId,
    role: row.role,
    orgAdmin: row.orgAdmin,
    user: { id: row.userId, name: row.userName, email: row.userEmail },
    organisation: { id: row.organisationId, name: row.organisationName },
  };
}

/** Ends a session. Ending one that has already ended changes nothing. */
export async function revokeSession(db: Db, id: string, now: Date): Promise<void> {
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.id, id), isNull(sessions.revokedAt)));
}

/** Removes sessions that ended more than a day ago. Called at start-up and hourly. */
export async function deleteEndedSessions(db: Db, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  await db
    .delete(sessions)
    .where(sql`${sessions.expiresAt} < ${cutoff} OR ${sessions.revokedAt} < ${cutoff}`);
}
