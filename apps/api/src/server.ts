/*
 * The entry point: load the configuration, build the app, listen, and close cleanly.
 *
 * A configuration error prints the names of the variables at fault (never a value) and exits 1.
 *
 * On SIGINT or SIGTERM the server stops accepting connections, lets requests in flight finish,
 * ends the database pool and exits 0. If that takes more than 10 seconds it exits 1. On Windows
 * only Ctrl+C (SIGINT) is delivered.
 */
import { buildApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { createReadinessChecks } from "./readiness.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();

  const pool = createPool({
    connectionString: config.DATABASE_URL,
    onIdleError: (code) => app.log.warn({ code }, "idle database connection failed"),
  });
  const app = await buildApp(config, { pool, readiness: createReadinessChecks(config, pool) });

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "shutting down");
    setTimeout(() => {
      app.log.error("shutdown took too long; exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    app.close().then(
      () => process.exit(0),
      (error: unknown) => {
        app.log.error({ err: error }, "shutdown failed");
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

main().catch((error: unknown) => {
  // A ConfigError's message holds variable names and fixed text only.
  const message =
    error instanceof ConfigError
      ? error.message
      : `The API did not start: ${error instanceof Error ? error.message : "unknown error"}`;
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
