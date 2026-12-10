/** @clearshade/api: the Fastify platform API. `server.ts` is the entry point; this is what other packages and tests import. */
export const packageName = "@clearshade/api";

export { buildApp, type App, type AppDeps } from "./app.js";
export { CONFIG_KEYS, ConfigError, Env, loadConfig, type Config } from "./config.js";
export { createPool, type AppPool, type Queryable } from "./db/pool.js";
export * from "./errors.js";
export { REDACT_PATHS, REDACTED } from "./logging.js";
export { READINESS_CHECKS, type ReadinessCheck, type ReadinessChecks } from "./plugins/health.js";
export { createReadinessChecks } from "./readiness.js";
