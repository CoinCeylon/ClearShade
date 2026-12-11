/*
 * The worker process: `pnpm --filter @clearshade/worker start`.
 *
 * Order of start-up: configuration, then the deployment check (a deployment file that does not
 * match plutus.json stops the worker here), the database, the queue and its jobs, the health
 * server. SIGTERM or SIGINT stops it: no new jobs, the running job finishes, the pool closes, exit
 * 0. If that takes more than 30 seconds the process exits 1.
 */
import { koiosChainReader } from "@clearshade/api/chain";
import { createDb, createPool } from "@clearshade/api/db";
import { organisationOfKeyHash } from "@clearshade/api/events";
import { createChainProvider, isOutage } from "@clearshade/cardano";

import { loadTargets } from "../indexer/targets.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { pgBossQueue } from "./queue.js";
import { startWorker } from "./worker.js";

const EXIT_AFTER_MS = 30_000;
const JOBS_FINISH_WITHIN_MS = 25_000;

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    // Names and what was expected. Never a value.
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  const log = createLogger(config.logLevel);
  const targets = loadTargets(config.network);
  const pool = createPool({ connectionString: config.databaseUrl });
  const db = createDb(pool);
  // Submission goes through the chain provider of @clearshade/cardano (Koios on Preprod).
  const node = createChainProvider(
    "preprod",
    config.koiosApiToken === undefined ? {} : { koiosToken: config.koiosApiToken },
  );
  const worker = await startWorker({
    db,
    submitter: { submitTx: (txCbor) => node.submitTx(txCbor), tipSlot: () => node.tipSlot(), isOutage },
    chain: koiosChainReader({
      baseUrl: config.koiosUrl,
      fetch: (url, init) => fetch(url, init),
      ...(config.koiosApiToken === undefined ? {} : { token: config.koiosApiToken }),
    }),
    queue: pgBossQueue({ connectionString: config.databaseUrl, log }),
    targets,
    log,
    organisationOfKeyHash: async (keyHash) => (await organisationOfKeyHash(db, keyHash)) ?? null,
    confirmationDepth: config.confirmationDepth,
    pollSeconds: config.pollSeconds,
    rollbackWindowBlocks: config.rollbackWindowBlocks,
    health: { port: config.healthPort, host: config.healthHost },
  });

  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "signal received");
    const hard = setTimeout(() => {
      log.error({}, "did not stop within 30 seconds: exiting");
      process.exit(1);
    }, EXIT_AFTER_MS);
    hard.unref();
    worker
      .stop({ timeoutMs: JOBS_FINISH_WITHIN_MS })
      .then(() => pool.end())
      .then(
        () => process.exit(0),
        (error: unknown) => {
          log.error({ err: error }, "stopping failed");
          process.exit(1);
        },
      );
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

main().catch((error: unknown) => {
  // Before the logger exists, or a fault in start-up: the class of the error only, never its content.
  process.stderr.write(
    `The worker could not start: ${error instanceof Error ? error.name : "unknown error"}\n`,
  );
  process.exit(1);
});
