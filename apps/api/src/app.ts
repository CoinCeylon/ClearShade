/*
 * Builds the API: one Fastify instance with everything every endpoint relies on.
 *
 *   const app = await buildApp(config, deps);
 *
 * `server.ts` listens on it; tests call `app.inject(...)`. Nothing here reads the environment or
 * opens a connection: the configuration and every outside dependency (the database pool, the
 * readiness checks) come in as arguments, so a test passes fakes.
 *
 * To add endpoints, add a route file and register it in routes/v1/index.ts. To give routes a new
 * dependency, add a field to `AppDeps`; routes read it from `app.deps`.
 */
import Fastify, { LogController } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";

import type { Config } from "./config.js";
import type { RandomBytes } from "./auth/api-keys.js";
import type { CheckQueue, FinancingRequestLookup } from "./checks/ports.js";
import type { Db } from "./db/client.js";
import type { AppPool } from "./db/pool.js";
import type { DocumentFiles } from "./documents/files.js";
import { loggerOptions, type LogStream } from "./logging.js";
import type { TitleActions } from "./titles/actions.js";
import { authPlugin } from "./plugins/auth.js";
import { healthPlugin, type ReadinessChecks } from "./plugins/health.js";
import { openApiPlugin } from "./plugins/openapi.js";
import {
  clientErrorHandler,
  frameworkErrorHandler,
  problemDetailsPlugin,
} from "./plugins/problem-details.js";
import { genReqId, requestIdPlugin } from "./plugins/request-id.js";
import { BODY_LIMIT_BYTES, securityPlugin } from "./plugins/security.js";
import { v1Routes } from "./routes/v1/index.js";

/** What the API needs from outside. Later issues add their own fields. */
export type AppDeps = {
  /** The database pool. Ended when the app closes. */
  pool: AppPool;
  /** The typed database client over that pool. */
  db: Db;
  /** The checks behind GET /readyz. */
  readiness: ReadinessChecks;
  /** Where log lines go. Left out, they go to stdout. */
  logStream?: LogStream;
  /** Time each readiness check is given. Left out, 2 seconds. */
  readinessTimeoutMs?: number;
  /** The clock. Left out, the system's. Tests set it to make sessions and keys expire. */
  now?: () => Date;
  /** Where random bytes for session tokens and API keys come from. Left out, the system's. */
  random?: RandomBytes;
  /** Where the sealed files of uploaded documents go (#41). Left out, uploads are refused with 503. */
  documentFiles?: DocumentFiles;
  /** Hands a new check to the worker's queue (#41, #33). Left out, starting a check is refused with 503. */
  checkQueue?: CheckQueue;
  /** Which financing requests reference a check (#42). Left out, the `financing_requests` table is read. */
  financingRequests?: FinancingRequestLookup;
  /**
   * The on-chain actions on titles (#32): the builders over a chain provider, with the fee sponsor
   * and custody. Left out, the endpoints that build or sign a transaction answer 503.
   */
  titleActions?: TitleActions;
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
    logger: loggerOptions(config.LOG_LEVEL, deps.logStream),
    bodyLimit: BODY_LIMIT_BYTES,
    // Fastify 5 ignores an incoming request-ID header unless told otherwise; genReqId reads the
    // header itself and accepts only a safe value.
    genReqId,
    // Fastify's own request log holds the raw URL. plugins/request-id.ts writes ours.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "requestId" }),
    frameworkErrors: frameworkErrorHandler,
    clientErrorHandler,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorate("config", config);
  app.decorate("deps", deps);

  await app.register(requestIdPlugin);
  await app.register(problemDetailsPlugin);
  await app.register(securityPlugin, { config });
  // Before every route and every plugin that adds routes, so that each one is limited,
  // authenticated and checked, and each request has `principal`.
  await app.register(authPlugin, { config });
  // Before any route, so that every route is in the document.
  await app.register(openApiPlugin);

  await app.register(healthPlugin, {
    checks: deps.readiness,
    ...(deps.readinessTimeoutMs === undefined ? {} : { timeoutMs: deps.readinessTimeoutMs }),
  });
  await app.register(v1Routes, { prefix: "/v1" });

  // `app.close()` stops accepting connections, lets requests in flight finish, then ends the pool.
  // A request that was running when the close began must also give up its connection when it is
  // answered: otherwise a keep-alive client holds the server open until the keep-alive timeout.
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
    await deps.checkQueue?.close?.();
    await deps.pool.end();
  });

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;
