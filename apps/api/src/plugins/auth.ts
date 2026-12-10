/*
 * Authentication and access control for every route under /v1 (DESIGN §8.1, §8.3, §12.1).
 *
 * In the order a request meets them:
 *
 *   1. rate limit            (auth/rate-limit.ts)   before any work is done for the caller
 *   2. who is calling        (auth/principal.ts)    API key, session cookie, or public
 *   3. CSRF                  (auth/csrf.ts)         for a cookie request that changes something
 *   4. may they do this      (auth/rbac.ts)         the route's permission against the caller's role
 *   5. idempotency           (auth/idempotency.ts)  on routes that ask for it, once the body is read
 *
 * Steps 2 to 4 run before the body is parsed, so an anonymous caller cannot make the API read a
 * megabyte of JSON it will refuse anyway.
 *
 * Every /v1 route must say what it needs: `config: { permission: "title:issue" }`, or
 * `permission: "public"` for a route that anyone may call. A /v1 route without one stops the API at
 * start-up, so a new endpoint cannot be left open by forgetting.
 */
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";

import { writeAudit } from "../auth/audit.js";
import { changesState, CSRF_HEADER, csrfTokenMatches, originMatches } from "../auth/csrf.js";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  IDEMPOTENCY_HEADER,
  readIdempotencyKey,
  releaseIdempotencyKey,
  REPLAYED_HEADER,
  requestHash,
} from "../auth/idempotency.js";
import { callerOf, principalId, PUBLIC, resolvePrincipal, type Principal } from "../auth/principal.js";
import {
  createLimiter,
  globalBucket,
  limitExceeded,
  LIMITS,
  MINUTE_MS,
  type Limiter,
} from "../auth/rate-limit.js";
import { decide, isPermission, roleMay, type RoutePermission } from "../auth/rbac.js";
import type { Config } from "../config.js";
import { forbidden, ProblemError, unauthenticated } from "../errors.js";
import { PROBLEM_CONTENT_TYPE } from "./problem-details.js";

declare module "fastify" {
  interface FastifyContextConfig {
    /** What the caller needs to use this route. Required on every /v1 route. */
    permission?: RoutePermission;
    /** The route follows the Idempotency-Key contract (auth/idempotency.ts). */
    idempotent?: boolean;
    /**
     * `origin-only`: the route checks the Origin header and no CSRF token, because its caller has
     * no session yet (sign-in).
     */
    csrf?: "origin-only";
  }
  interface FastifyInstance {
    /** The time, from `deps.now` when a test sets it. */
    now(): Date;
    /** Every route that declared a permission, as registered. */
    routePermissions: { method: string; url: string; permission: RoutePermission }[];
    /** Limits counted by hand (auth/rate-limit.ts). */
    limiters: { signInPerEmail: Limiter; refusedKeys: Limiter };
  }
  interface FastifyRequest {
    /** Set while this request owns an idempotency key whose answer is still to be kept. */
    idempotency: { principal: string; key: string } | null | undefined;
  }
}

const V1 = /^\/v1(\/|$)/;
const PRINCIPAL = Symbol("principal");

/** Stops start-up if a /v1 route does not declare what it needs. */
function checkRoute(
  method: string | string[],
  url: string,
  config: { permission?: RoutePermission; idempotent?: boolean } | undefined,
): void {
  if (!V1.test(url)) return;
  const name = `${[method].flat().join(",")} ${url}`;
  const permission = config?.permission;
  if (permission === undefined)
    throw new Error(`Route ${name} declares no permission. Add config: { permission: "…" } (or "public").`);
  if (permission !== "public" && !isPermission(permission))
    throw new Error(`Route ${name} declares a permission that is not in the matrix: ${String(permission)}`);
  if (config?.idempotent === true && (permission === "public" || roleMay("public", permission)))
    throw new Error(`Route ${name} is idempotent but public: an idempotency key belongs to a caller.`);
}

const csrfFailed = () => new ProblemError("csrf-failed");

export const authPlugin = fp(
  async (app: FastifyInstance, options: { config: Config }) => {
    const { config } = options;
    const { db } = app.deps;
    app.decorate("now", () => app.deps.now?.() ?? new Date());

    await app.register(cookie);
    await app.register(rateLimit, {
      global: true,
      max: LIMITS.global,
      timeWindow: MINUTE_MS,
      hook: "onRequest",
      keyGenerator: globalBucket,
      errorResponseBuilder: limitExceeded,
    });
    app.decorate("limiters", {
      signInPerEmail: createLimiter(app, "sign-in-email", LIMITS.signInPerEmail),
      refusedKeys: createLimiter(app, "refused-key", LIMITS.refusedKeysPerAddress),
    });

    // Public until step 2 has run. (A request decoration may not start as a shared object.)
    app.decorateRequest("principal", {
      getter(this: FastifyRequest & { [PRINCIPAL]?: Principal }) {
        return this[PRINCIPAL] ?? PUBLIC;
      },
      setter(this: FastifyRequest & { [PRINCIPAL]?: Principal }, value: Principal) {
        this[PRINCIPAL] = value;
      },
    });
    app.decorateRequest("idempotency", null);
    app.decorate("routePermissions", []);
    app.addHook("onRoute", (route) => {
      checkRoute(route.method, route.url, route.config);
      const permission = route.config?.permission;
      if (permission !== undefined)
        for (const method of [route.method].flat())
          app.routePermissions.push({ method, url: route.url, permission });
    });

    if (config.DEMO_MODE)
      app.log.warn(
        "DEMO_MODE is on: demo sign-in without a password is available. Never use it with real data.",
      );

    /** A refusal is recorded; if recording fails, the refusal still stands. */
    const auditDenial = async (request: FastifyRequest, permission: string, reason: string) => {
      try {
        await writeAudit(
          db,
          request,
          {
            action: "access.denied",
            outcome: "denied",
            details: { permission, reason, route: request.routeOptions.url ?? "" },
          },
          app.now(),
        );
      } catch (error) {
        request.log.error({ err: error }, "audit entry for a denial was not written");
      }
    };

    app.addHook("preParsing", async (request) => {
      const routeConfig = request.routeOptions.config;
      const permission = routeConfig.permission;
      // Routes outside /v1 (health, the docs) have no caller to work out.
      if (permission === undefined) return;

      // 2. Who is calling.
      if (request.headers.authorization !== undefined)
        await app.limiters.refusedKeys.check(request, request.ip);
      request.principal = await resolvePrincipal(request, {
        db,
        now: app.now(),
        onKeyRefused: () => app.limiters.refusedKeys.count(request, request.ip),
      });

      // 3. CSRF, for what a browser could be made to send.
      if (changesState(request.method)) {
        const fromWebApp = originMatches(config.WEB_ORIGIN, request.headers.origin);
        if (routeConfig.csrf === "origin-only") {
          if (!fromWebApp) throw csrfFailed();
        } else if (request.principal.kind === "user") {
          const token = request.headers[CSRF_HEADER];
          if (!fromWebApp || !csrfTokenMatches(config.SESSION_SECRET, request.principal.sessionId, token))
            throw csrfFailed();
        }
      }

      // 4. May they do this.
      const decision = decide(callerOf(request.principal), permission);
      if (decision.allowed) return;
      if (decision.reason === "unauthenticated")
        throw unauthenticated("Sign in, or send an API key, to do this.");
      await auditDenial(request, permission, decision.reason);
      throw forbidden();
    });

    // 5. Idempotency, once the body has been read and checked.
    app.addHook("preHandler", async (request, reply) => {
      if (request.routeOptions.config.idempotent !== true) return;
      const key = readIdempotencyKey(request.headers[IDEMPOTENCY_HEADER]);
      const principal = principalId(request.principal);
      if (principal === undefined) throw unauthenticated();
      const route = request.routeOptions.url ?? "";
      const hash = requestHash({
        method: request.method,
        route,
        params: request.params,
        query: request.query,
        body: request.body,
      });

      let claim;
      try {
        claim = await claimIdempotencyKey(db, {
          principal,
          key,
          method: request.method,
          route,
          hash,
          now: app.now(),
        });
      } catch (error) {
        if (error instanceof ProblemError && error.slug === "idempotency-key-reused")
          await writeAudit(
            db,
            request,
            { action: "idempotency.key-reused", outcome: "denied", details: { route } },
            app.now(),
          );
        throw error;
      }
      if (claim.outcome === "owned") {
        request.idempotency = { principal, key };
        return;
      }
      return replay(reply, claim.status, claim.body);
    });

    app.addHook("onSend", async (request, reply, payload) => {
      // Nothing to keep unless this request claimed a key (also on a route that predates this plugin).
      const owner = request.idempotency ?? null;
      if (owner === null) return payload;
      request.idempotency = null;
      if (reply.statusCode >= 500) {
        await releaseIdempotencyKey(db, owner);
        return payload;
      }
      let body: unknown = null;
      if (typeof payload === "string" && payload !== "") {
        try {
          body = JSON.parse(payload) as unknown;
        } catch {
          // An answer that is not JSON cannot be given again: forget the key instead.
          await releaseIdempotencyKey(db, owner);
          return payload;
        }
      }
      await completeIdempotencyKey(db, owner, { status: reply.statusCode, body });
      return payload;
    });
  },
  { name: "auth", dependencies: ["problem-details"] },
);

/** Sends a kept answer again: the same status and body, marked as a replay. */
function replay(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  void reply.code(status).header(REPLAYED_HEADER, "true");
  if (body === null || body === undefined) return reply.send();
  return reply
    .type(status >= 400 ? PROBLEM_CONTENT_TYPE : "application/json; charset=utf-8")
    .send(JSON.stringify(body));
}
