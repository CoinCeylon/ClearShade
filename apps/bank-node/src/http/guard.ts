/*
 * Who may call what (#39): sessions, roles, the CSRF check, idempotency keys and the audit row
 * of every request that changes something.
 *
 * Every route under /api declares its access in its route config; a route that does not is a
 * fault found when the node starts, not at the first request:
 *
 *   public        no session needed (the console's configuration, sign-in, the demo faucet)
 *   officer       a signed-in officer
 *   approver      a signed-in officer whose role is `approver`
 *   peer          another bank's node, proved by an HMAC (console/peers.ts)
 *   loan_system   the bank's own loan system, proved by its API key (routes/booking.ts)
 *
 * A request that carries the session cookie and is not a GET must also carry `x-csrf-token`,
 * the token `GET /api/me` returned for this session: a browser attaches the cookie to a request
 * any page makes, but only this console's own pages know the token. There is no CORS: the
 * console is served from the node's own origin (threat T24).
 */
import { timingSafeEqual } from "node:crypto";

import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

import {
  createSessions,
  sessionCookieName,
  sessionCookieOptions,
  type Session,
  type Sessions,
} from "../auth/sessions.js";
import { idempotencyKeys } from "../db/schema.js";
import { forbidden, ProblemError, unauthenticated } from "./errors.js";

export const ACCESS_LEVELS = ["public", "officer", "approver", "peer", "loan_system"] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

export const CSRF_HEADER = "x-csrf-token";
export const IDEMPOTENCY_HEADER = "idempotency-key";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VALID_IDEMPOTENCY_KEY = /^[A-Za-z0-9:_-]{8,128}$/;

declare module "fastify" {
  interface FastifyContextConfig {
    /** Who may call the route. Required for every route under /api. */
    access?: Access;
    /** The route must be given an Idempotency-Key. */
    idempotent?: "required";
    /** False for routes that write their own audit rows (sign-in, sign-out). */
    audit?: boolean;
  }
  interface FastifyRequest {
    /** The signed-in officer's session, on `officer` and `approver` routes. */
    session?: Session;
    /** Who acted, when it is not an officer: `peer:<id>` or `loan-system`. */
    actor?: string;
    /** What the action was on, when the route's `:id` is not it. */
    auditSubject?: string;
    /** A Cardano or Midnight transaction the action made, for its audit row. */
    auditTx?: string;
    /** The Idempotency-Key of this request, once it was checked. */
    idempotencyKey?: string;
  }
  interface FastifyInstance {
    officerSessions: Sessions;
    sessionCookie: { name: string; options: ReturnType<typeof sessionCookieOptions> };
    /** The session of this request's cookie, or a 401 problem. */
    requireSession(request: FastifyRequest): Promise<Session>;
  }
}

/** Compares two strings without telling, by the time taken, where they differ. */
export function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const isApi = (url: string | undefined): boolean => url === "/api" || (url?.startsWith("/api/") ?? false);

/** Routes that existed before access levels and are public by nature. */
const PUBLIC_BY_PATH = new Set(["/api/config"]);

/** Every route under /api with its access, as registered. Tests walk it. */
export type RouteAccess = { method: string; url: string; access: Access };

export const guardPlugin = fp(
  (app: FastifyInstance, _options: Record<never, never>, done: (error?: Error) => void) => {
    const { config, deps } = app;
    const production = config.NODE_ENV === "production";
    const sessions = createSessions(deps.db, config.sessionSecret);
    const cookieName = sessionCookieName(config.BANK_ID, production);
    const routes: RouteAccess[] = [];

    app.decorate("officerSessions", sessions);
    app.decorate("sessionCookie", { name: cookieName, options: sessionCookieOptions(production) });
    app.decorate("apiRoutes", routes);
    app.decorate("requireSession", async (request: FastifyRequest) => {
      const session = await sessions.find(request.cookies[cookieName]);
      if (session === null) throw unauthenticated();
      return session;
    });

    app.addHook("onRoute", (route) => {
      if (!isApi(route.url)) return;
      const access = route.config?.access ?? (PUBLIC_BY_PATH.has(route.url) ? "public" : undefined);
      if (access === undefined)
        throw new Error(`the route ${String(route.method)} ${route.url} declares no access level`);
      for (const method of Array.isArray(route.method) ? route.method : [route.method])
        if (method !== "HEAD" && method !== "OPTIONS") routes.push({ method, url: route.url, access });
    });

    // Before the body is read: who is calling, and may they.
    app.addHook("onRequest", async (request) => {
      const access = request.routeOptions.config.access;
      if (access !== "officer" && access !== "approver") return;
      const session = await sessions.find(request.cookies[cookieName]);
      if (session === null) throw unauthenticated();
      if (access === "approver" && session.officer.role !== "approver")
        throw forbidden("This action needs an approver.");
      if (!SAFE_METHODS.has(request.method) && !sameSecret(request.headers[CSRF_HEADER], session.csrfToken))
        throw new ProblemError("csrf-failed", {
          detail: "This page is out of date. Reload it and try again.",
        });
      request.session = session;
    });

    // The same action sent again, under the same key, gets the answer the first one got.
    app.addHook("preHandler", async (request, reply) => {
      const { access, idempotent } = request.routeOptions.config;
      if (SAFE_METHODS.has(request.method) || (access !== "officer" && access !== "approver")) return;
      const key = request.headers[IDEMPOTENCY_HEADER];
      if (key === undefined) {
        if (idempotent === "required")
          throw new ProblemError("idempotency-key-required", {
            detail: "Send an Idempotency-Key header with this action.",
          });
        return;
      }
      if (typeof key !== "string" || !VALID_IDEMPOTENCY_KEY.test(key))
        throw new ProblemError("idempotency-key-required", {
          detail: "The Idempotency-Key must be 8 to 128 letters, digits, colons, hyphens or underscores.",
        });
      const officerId = request.session?.officer.id ?? "";
      const [seen] = await deps.db
        .select()
        .from(idempotencyKeys)
        .where(and(eq(idempotencyKeys.officerId, officerId), eq(idempotencyKeys.key, key)));
      if (seen === undefined) {
        request.idempotencyKey = key;
        return;
      }
      if (seen.route !== routeOf(request))
        throw new ProblemError("idempotency-key-reused", {
          detail: "This Idempotency-Key was used for another action.",
        });
      void reply.header("idempotent-replay", "true").code(seen.status);
      return seen.body === null ? reply.send() : reply.send(seen.body);
    });

    // After the handler, before the answer leaves: remember it under its key, and write the
    // audit row. A row that cannot be written fails the request: an action is never reported
    // as done without its record.
    app.addHook("onSend", async (request, reply, payload: unknown) => {
      const route = request.routeOptions.url;
      // What an officer's screen reads is the bank's own data, and is the state of a moment: no
      // browser and nothing between it and the node keeps a copy.
      if (isApi(route) && !reply.hasHeader("cache-control")) void reply.header("cache-control", "no-store");
      if (request.is404 || !isApi(route) || SAFE_METHODS.has(request.method)) return payload;
      const ok = reply.statusCode >= 200 && reply.statusCode < 300;
      const replay = reply.getHeader("idempotent-replay") === "true";

      if (ok && !replay && request.idempotencyKey !== undefined && request.session !== undefined) {
        let body: unknown = null;
        if (typeof payload === "string" && payload !== "") {
          try {
            body = JSON.parse(payload) as unknown;
          } catch {
            body = null;
          }
        }
        await deps.db
          .insert(idempotencyKeys)
          .values({
            officerId: request.session.officer.id,
            key: request.idempotencyKey,
            route: routeOf(request),
            status: reply.statusCode,
            body,
          })
          .onConflictDoNothing();
      }

      if (request.routeOptions.config.audit !== false && !replay) {
        const subject = request.auditSubject ?? (request.params as { id?: unknown } | undefined)?.id;
        await deps.audit({
          actor: request.session?.officer.id ?? request.actor ?? "anonymous",
          action: `api.${request.method.toLowerCase()} ${route ?? ""}`,
          ...(typeof subject === "string" ? { subject } : {}),
          requestId: request.id,
          detail: {
            status: reply.statusCode,
            outcome: ok ? "done" : reply.statusCode < 500 ? "refused" : "failed",
            ...(request.auditTx ? { txHash: request.auditTx } : {}),
          },
        });
      }
      return payload;
    });

    done();
  },
  { name: "guard", dependencies: ["@fastify/cookie"] },
);

/** The method and the actual path, without its query: what an Idempotency-Key is bound to. */
function routeOf(request: FastifyRequest): string {
  const end = request.url.indexOf("?");
  return `${request.method} ${end === -1 ? request.url : request.url.slice(0, end)}`;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every route under /api and who may call it. */
    apiRoutes: RouteAccess[];
  }
}

/** Sends a problem that has no type of its own (501, say). */
export function plainProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  status: number,
  title: string,
  detail?: string,
): FastifyReply {
  return reply
    .code(status)
    .header("cache-control", "no-store")
    .type("application/problem+json; charset=utf-8")
    .send(
      JSON.stringify({
        type: "about:blank",
        title,
        status,
        ...(detail === undefined ? {} : { detail }),
        instance: request.url.split("?")[0],
        requestId: request.id,
      }),
    );
}
