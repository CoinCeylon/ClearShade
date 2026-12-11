/*
 * Builds the bank node: one Fastify instance with everything every route relies on.
 *
 *   const app = await buildApp(config, deps);
 *
 * `server.ts` listens on it; tests call `app.inject(...)`. Nothing here reads the environment,
 * a secret file or the network: the configuration and every outside dependency come in as
 * arguments, so a test passes fakes.
 *
 * The patterns are the platform API's (#13): request IDs, problem documents, a request log with
 * route patterns only, /healthz and /readyz. The code is a copy, on purpose: a bank node is the
 * bank's own service and does not depend on the platform's app.
 *
 * API routes live under /api. With CONSOLE_DIST set, the console host (#36) serves the built
 * console from the same origin, and owns GET /api/config and the not-found handler.
 */
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import Fastify, { LogController } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";

import type { Audit } from "./audit.js";
import type { Config } from "./config.js";
import type { ConsoleDeps } from "./console/context.js";
import { registerConsoleHost } from "./console-host.js";
import type { Db } from "./db/client.js";
import { healthPlugin, type Readiness } from "./health.js";
import { guardPlugin } from "./http/guard.js";
import { openApiPlugin } from "./http/openapi.js";
import { clientErrorHandler, frameworkErrorHandler, problemDetailsPlugin } from "./http/problem-details.js";
import { genReqId, requestIdPlugin } from "./http/request-id.js";
import { secretGuardPlugin } from "./http/secret-guard.js";
import { loggerOptions, type LogStream } from "./logging.js";
import { authRoutes, type AuthOptions } from "./routes/auth.js";
import { bookingRoutes } from "./routes/booking.js";
import { demoRoutes } from "./routes/demo.js";
import { financingRoutes } from "./routes/financing.js";
import { loanRoutes } from "./routes/loans.js";
import { alertRoutes } from "./routes/alerts.js";
import { salesRoutes } from "./routes/sales.js";
import type { Scrubber } from "./scrubber.js";

/** JSON bodies up to 1 MiB. */
export const BODY_LIMIT_BYTES = 1_048_576;

/** What the node needs from outside. Later issues (#31, #39) add their own fields. */
export type AppDeps = {
  /** The database pool. Ended when the app closes. */
  pool: { end(): Promise<void> };
  db: Db;
  /** Knows every secret this process holds; log lines and response bodies pass through it. */
  scrubber: Scrubber;
  audit: Audit;
  /** The checks behind GET /readyz. */
  readiness: Readiness;
  /** The Midnight side, stopped when the app closes. */
  midnight?: { stop(): Promise<void> };
  /** The saga loop (#31), stopped first when the app closes: no step starts on a closing node. */
  saga?: { stop(): Promise<void> };
  /** What the console's routes work with (#39). Left out, the node has sign-in and health only. */
  console?: ConsoleDeps;
  /** Where log lines go. Left out, they go to stdout. */
  logStream?: LogStream;
  /** Time each readiness check is given. Left out, 2 seconds. */
  readinessTimeoutMs?: number;
  auth?: AuthOptions;
};

declare module "fastify" {
  interface FastifyInstance {
    /** The validated configuration. */
    config: Config;
    /** The outside dependencies given to `buildApp`. */
    deps: AppDeps;
  }
}

export async function buildApp(config: Config, deps: AppDeps) {
  const app = Fastify({
    logger: loggerOptions(config.LOG_LEVEL, deps.scrubber, deps.logStream),
    bodyLimit: BODY_LIMIT_BYTES,
    // Fastify 5 ignores an incoming request-ID header unless told otherwise; genReqId reads the
    // header itself and accepts only a safe value.
    genReqId,
    // Fastify's own request log holds the raw URL. http/request-id.ts writes ours.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "requestId" }),
    frameworkErrors: frameworkErrorHandler,
    clientErrorHandler,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("config", config);
  app.decorate("deps", deps);

  await app.register(requestIdPlugin);
  // Before any route, so that every route is in the OpenAPI document.
  await app.register(openApiPlugin);
  await app.register(problemDetailsPlugin, { notFound: config.CONSOLE_DIST === undefined });
  await app.register(cookie);
  // Sessions, roles, the CSRF check, idempotency keys and audit rows, for every route under /api.
  await app.register(guardPlugin);

  if (config.CONSOLE_ORIGIN !== undefined) {
    // A page is served on the console's own origin only. Asked for under another name of this
    // machine ("localhost", an IP address), the browser is sent to the right one, so the session
    // cookie is only ever set for that host. The API, the health checks and the other banks'
    // nodes are not browsers looking for a page, and are answered under any name.
    const origin = config.CONSOLE_ORIGIN;
    const { host } = new URL(origin);
    app.addHook("onRequest", async (request, reply) => {
      const path = request.url.split("?")[0] ?? "";
      const page = !path.startsWith("/api/") && path !== "/api" && path !== "/healthz" && path !== "/readyz";
      if (page && (request.method === "GET" || request.method === "HEAD") && request.headers.host !== host)
        return reply.redirect(`${origin}${request.url}`, 308);
    });
  }

  if (config.CONSOLE_DIST === undefined) {
    // The API alone returns JSON, never a page: its policy allows nothing at all.
    await app.register(helmet, {
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { "default-src": ["'none'"], "frame-ancestors": ["'none'"] },
      },
      strictTransportSecurity: config.NODE_ENV === "production" ? { maxAge: 15_552_000 } : false,
      referrerPolicy: { policy: "no-referrer" },
      xFrameOptions: { action: "deny" },
    });
    app.get("/api/config", (_request, reply) =>
      reply.header("cache-control", "no-store").send(config.console),
    );
  } else {
    await registerConsoleHost(app, { config: config.console, consoleDist: config.CONSOLE_DIST });
  }

  await app.register(healthPlugin, {
    readiness: deps.readiness,
    ...(deps.readinessTimeoutMs === undefined ? {} : { timeoutMs: deps.readinessTimeoutMs }),
  });
  await app.register(authRoutes, { prefix: "/api", ...deps.auth });
  if (deps.console !== undefined) {
    const routes = { prefix: "/api", console: deps.console };
    await app.register(financingRoutes, routes);
    await app.register(loanRoutes, routes);
    await app.register(salesRoutes, routes);
    await app.register(alertRoutes, routes);
    await app.register(demoRoutes, routes);
    if (deps.console.loanSystemKey !== undefined)
      await app.register(bookingRoutes, { ...routes, key: deps.console.loanSystemKey });
    // The API's own description, for a signed-in officer.
    app.get("/api/docs", { config: { access: "officer" }, schema: { hide: true } }, (_request, reply) =>
      reply.header("cache-control", "no-store").send(app.swagger()),
    );
  }

  // Last, so that it sees every body after the other hooks have run.
  await app.register(secretGuardPlugin, { scrubber: deps.scrubber });

  // `app.close()` stops accepting connections, lets requests in flight finish, then stops the
  // wallet and ends the pool. A request that was running when the close began must also give up
  // its connection when it is answered, or a keep-alive client holds the server open.
  let closing = false;
  app.addHook("preClose", (done) => {
    closing = true;
    done();
  });
  app.addHook("onSend", (_request, reply, payload, next) => {
    if (closing) reply.header("connection", "close");
    next(null, payload);
  });
  app.addHook("onClose", async () => {
    await deps.saga?.stop();
    await deps.midnight?.stop();
    await deps.pool.end();
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
