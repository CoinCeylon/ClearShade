/*
 * CSRF protection for requests that carry the session cookie (DESIGN §12.1, T19).
 *
 * A browser attaches the cookie by itself, also to a request that another site makes. So a
 * request that changes something and is authenticated by the cookie must also carry two things
 * another site cannot supply:
 *   - an `Origin` header equal to the web app's origin;
 *   - `X-CSRF-Token`, which the web app reads from GET /v1/auth/session and keeps in memory.
 *
 * The token is base64url(HMAC-SHA-256(SESSION_SECRET, "csrf:" + session ID)): tied to one session,
 * not stored anywhere, and useless without the cookie. API-key requests are exempt: a key is sent
 * on purpose by the caller's own code, never by a browser on its own.
 */
import { timingSafeEqual } from "node:crypto";

import { hmacSha256, utf8 } from "@clearshade/shared";

export const CSRF_HEADER = "x-csrf-token";

/** Methods that only read. Every other method needs the CSRF check when the cookie is used. */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const changesState = (method: string): boolean => !SAFE_METHODS.has(method.toUpperCase());

export function csrfTokenFor(secret: Uint8Array, sessionId: string): string {
  return Buffer.from(hmacSha256(secret, utf8(`csrf:${sessionId}`))).toString("base64url");
}

/** Whether `presented` is this session's token. Compared in constant time. */
export function csrfTokenMatches(secret: Uint8Array, sessionId: string, presented: unknown): boolean {
  if (typeof presented !== "string") return false;
  const expected = Buffer.from(csrfTokenFor(secret, sessionId));
  const given = Buffer.from(presented);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Whether the request comes from the web app's own pages. A missing header is not a match. */
export function originMatches(webOrigin: string, origin: unknown): boolean {
  return typeof origin === "string" && origin === webOrigin;
}
