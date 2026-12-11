/*
 * Who is calling. Worked out once per request, before anything else looks at the request:
 *
 *   Authorization: Bearer cs_test_…   an API key: its organisation, key role and scopes
 *   Cookie: cs_session=…              a signed-in person: user, organisation, membership role
 *   neither                           public
 *
 * Both on one request is refused (400): a request has one caller. A key that is unknown, revoked or
 * expired gets one and the same 401, as does anything else in the Authorization header. A cookie
 * that names no live session is simply not a sign-in: the caller is public, and a route that needs
 * more answers 401.
 */
import type { FastifyRequest } from "fastify";

import type { Db } from "../db/client.js";
import { ProblemError } from "../errors.js";
import { findApiKey, looksLikeApiKey, touchApiKey, type ApiKeyRole } from "./api-keys.js";
import type { Caller } from "./rbac.js";
import { findSession, SESSION_COOKIE, type LiveSession } from "./sessions.js";

export type Principal =
  | { kind: "public" }
  | {
      kind: "user";
      userId: string;
      organisationId: string;
      role: LiveSession["role"];
      orgAdmin: boolean;
      sessionId: string;
      session: LiveSession;
    }
  | { kind: "api_key"; apiKeyId: string; organisationId: string; role: ApiKeyRole; scopes: string[] };

export const PUBLIC: Principal = Object.freeze({ kind: "public" });

declare module "fastify" {
  interface FastifyRequest {
    /** Who is calling. `public` until the auth hook has run. */
    principal: Principal;
  }
}

/** The principal as the role check sees it. */
export function callerOf(principal: Principal): Caller {
  if (principal.kind === "user") return { kind: "user", role: principal.role, orgAdmin: principal.orgAdmin };
  if (principal.kind === "api_key")
    return { kind: "api_key", role: principal.role, scopes: principal.scopes };
  return { kind: "public" };
}

/**
 * Who a record belongs to when it is kept per caller (idempotency keys): a person for a session,
 * the organisation for an API key, so that a rotated key keeps its organisation's records.
 */
export function principalId(principal: Principal): string | undefined {
  if (principal.kind === "user") return `user:${principal.userId}`;
  if (principal.kind === "api_key") return `org:${principal.organisationId}`;
  return undefined;
}

const BEARER = /^Bearer (\S+)$/;

/** One answer for every way a key can be wrong, so that a caller learns nothing from the difference. */
export const invalidApiKey = () =>
  new ProblemError("unauthenticated", {
    detail: "The API key is not valid.",
    headers: { "www-authenticate": "Bearer" },
  });

export type ResolveOptions = {
  db: Db;
  now: Date;
  /** Called when a key was presented and refused, to count failures per address. */
  onKeyRefused?: () => Promise<void> | void;
};

export async function resolvePrincipal(request: FastifyRequest, options: ResolveOptions): Promise<Principal> {
  const authorization = request.headers.authorization;
  const cookie = request.cookies[SESSION_COOKIE];

  if (authorization !== undefined) {
    if (cookie !== undefined)
      throw new ProblemError("validation-error", {
        detail: "Send an API key or a session cookie, not both.",
      });
    const token = BEARER.exec(authorization)?.[1];
    const key =
      token !== undefined && looksLikeApiKey(token)
        ? await findApiKey(options.db, token, options.now)
        : undefined;
    if (key === undefined) {
      await options.onKeyRefused?.();
      throw invalidApiKey();
    }
    await touchApiKey(options.db, key.id, options.now);
    return {
      kind: "api_key",
      apiKeyId: key.id,
      organisationId: key.organisationId,
      role: key.role,
      scopes: key.scopes,
    };
  }

  if (cookie !== undefined) {
    const session = await findSession(options.db, cookie, options.now);
    if (session !== undefined)
      return {
        kind: "user",
        userId: session.userId,
        organisationId: session.organisationId,
        role: session.role,
        orgAdmin: session.orgAdmin,
        sessionId: session.id,
        session,
      };
  }
  return PUBLIC;
}
