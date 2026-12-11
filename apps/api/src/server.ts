/*
 * The entry point: load the configuration, build the app, listen, and close cleanly.
 *
 * A configuration error prints the names of the variables at fault (never a value) and exits 1.
 *
 * On SIGINT or SIGTERM the server stops accepting connections, lets requests in flight finish,
 * ends the database pool and exits 0. If that takes more than 10 seconds it exits 1. On Windows
 * only Ctrl+C (SIGINT) is delivered.
 */
import { ConfigError, loadConfig } from "./config.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const config = loadConfig();

  // Loaded only now: a server that cannot start says so at once, without loading everything first.
  const [
    { buildApp },
    { createDb },
    { createPool },
    { startMaintenance },
    { createReadinessChecks },
    { directoryDocumentFiles, documentStoreFolder },
    { pgBossCheckQueue },
  ] = await Promise.all([
    import("./app.js"),
    import("./db/client.js"),
    import("./db/pool.js"),
    import("./maintenance.js"),
    import("./readiness.js"),
    import("./documents/files.js"),
    import("./checks/queue.js"),
  ]);

  const pool = createPool({
    connectionString: config.DATABASE_URL,
    onIdleError: (code) => app.log.warn({ code }, "idle database connection failed"),
  });
  const db = createDb(pool);
  // The on-chain actions (#32): the builders, the fee sponsor and custody. Loaded only when the
  // fee sponsor's key file and the custody master key are both configured; without them the
  // endpoints that build or sign a transaction answer 503.
  const missing = [
    ...(config.FEE_SPONSOR_SKEY_FILE === undefined ? ["FEE_SPONSOR_SKEY_FILE"] : []),
    ...(config.CUSTODY_MASTER_KEY === undefined ? ["CUSTODY_MASTER_KEY"] : []),
  ];
  const titleActions =
    missing.length === 0 ? await (await import("./titles/wire.js")).wireTitleActions(config, db) : undefined;
  const app = await buildApp(config, {
    pool,
    db,
    readiness: createReadinessChecks(config, pool),
    documentFiles: directoryDocumentFiles(documentStoreFolder(config.DOCUMENT_STORE_DIR)),
    ...(titleActions === undefined ? {} : { titleActions }),
    // The worker's queue (pg-boss, in the same database). It connects at the first check, and is
    // closed with the app.
    checkQueue: pgBossCheckQueue({
      connectionString: config.DATABASE_URL,
      onError: (reason) => app.log.warn({ reason }, "the check queue reported an error"),
    }),
  });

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

  if (titleActions === undefined)
    app.log.warn(
      { missing },
      "on-chain actions are not configured: issuing, transferring and pledging answer 503",
    );

  // Before listening: a hook cannot be added to a server that has started.
  startMaintenance(app);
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
