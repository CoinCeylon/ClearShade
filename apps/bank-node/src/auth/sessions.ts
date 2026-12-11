/*
 * Officer sessions (#30): a random token in an httpOnly cookie, and its keyed hash in the
 * database.
 *
 *   - The token is 32 random bytes. The database stores HMAC-SHA-256(SESSION_SECRET, token), so
 *     a copy of the table gives no usable session.
 *   - The cookie is host-only (no Domain), httpOnly, SameSite=Strict, and has one name per bank,
 *     so one bank's cookie is never read as another's. In production it also carries the
 *     `__Host-` prefix and Secure, which a browser enforces: HTTPS only, this host only, Path=/.
 *   - A session ends at sign-out (revoked), after SESSION_HOURS, or when the officer is disabled.
 *
 * Each session has a CSRF token, returned by sign-in and /api/me. #39 enforces it on every
 * request that changes something; SameSite=Strict is what protects the two routes here.
 */
import { createHmac, randomBytes } from "node:crypto";

import { and, eq, gt, isNull } from "drizzle-orm";

import type { BankId } from "../config.js";
import type { Db } from "../db/client.js";
import { officers, officerSessions } from "../db/schema.js";

export const SESSION_HOURS = 8;

export type Officer = { id: string; name: string; email: string; role: "officer" | "approver" };
export type Session = { id: string; officer: Officer; csrfToken: string };

/** `cs_bank_a_session`, or `__Host-cs_bank_a_session` in production. */
export const sessionCookieName = (bankId: BankId, production: boolean): string =>
  `${production ? "__Host-" : ""}cs_${bankId.replace("-", "_")}_session`;

export const sessionCookieOptions = (production: boolean) =>
  ({
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    // On http://127.0.0.1 a Secure cookie would not come back in every browser.
    secure: production,
    maxAge: SESSION_HOURS * 3600,
    // No `domain`: the cookie belongs to this exact host.
  }) as const;

const VALID_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export type Sessions = {
  /** Starts a session and returns the token for the cookie. The token is not kept anywhere else. */
  create(officerId: string): Promise<{ token: string; csrfToken: string }>;
  /** The session of a cookie value: live, not revoked, officer not disabled. Otherwise null. */
  find(token: string | undefined): Promise<Session | null>;
  /** Ends the session of a cookie value. Returns the session's ID when there was one. */
  revoke(token: string | undefined): Promise<string | null>;
};

export function createSessions(
  db: Db,
  sessionSecret: Buffer,
  options: { random?: (bytes: number) => Buffer; now?: () => Date } = {},
): Sessions {
  const random = options.random ?? randomBytes;
  const now = options.now ?? (() => new Date());
  const hashOf = (token: string) => createHmac("sha256", sessionSecret).update(token).digest();

  return {
    async create(officerId) {
      const token = random(32).toString("base64url");
      const csrfToken = random(32).toString("base64url");
      await db.insert(officerSessions).values({
        officerId,
        tokenHash: hashOf(token),
        csrfToken,
        expiresAt: new Date(now().getTime() + SESSION_HOURS * 3_600_000),
      });
      return { token, csrfToken };
    },

    async find(token) {
      if (token === undefined || !VALID_TOKEN.test(token)) return null;
      const rows = await db
        .select({
          id: officerSessions.id,
          csrfToken: officerSessions.csrfToken,
          officerId: officers.id,
          name: officers.name,
          email: officers.email,
          role: officers.role,
        })
        .from(officerSessions)
        .innerJoin(officers, eq(officers.id, officerSessions.officerId))
        .where(
          and(
            eq(officerSessions.tokenHash, hashOf(token)),
            isNull(officerSessions.revokedAt),
            gt(officerSessions.expiresAt, now()),
            isNull(officers.disabledAt),
          ),
        );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        id: row.id,
        csrfToken: row.csrfToken,
        officer: { id: row.officerId, name: row.name, email: row.email, role: row.role },
      };
    },

    async revoke(token) {
      if (token === undefined || !VALID_TOKEN.test(token)) return null;
      const rows = await db
        .update(officerSessions)
        .set({ revokedAt: now() })
        .where(and(eq(officerSessions.tokenHash, hashOf(token)), isNull(officerSessions.revokedAt)))
        .returning({ id: officerSessions.id });
      return rows[0]?.id ?? null;
    },
  };
}
