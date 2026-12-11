/*
 * The worker process: `pnpm --filter @clearshade/worker start`.
 *
 * Order of start-up: configuration, then the deployment check (a deployment file that does not
 * match plutus.json stops the worker here), the database, the AI check's own settings and
 * connection, the queue and its jobs, the health server. SIGTERM or SIGINT stops it: no new jobs,
 * the running job finishes, the pools close, exit 0. If that takes more than 30 seconds the process
 * exits 1.
 *
 * The AI check runs when `WORKER_DATABASE_URL` is set: a connection as the role `clearshade_worker`,
 * which is the only role that may store a signed report. Without it the worker indexes and confirms
 * and says once that it runs no checks. With it, a missing or wrong setting of the check (the
 * checker key, the document key, the model's API key) stops the worker with the setting's name.
 */
import { koiosChainReader } from "@clearshade/api/chain";
import { createDb, createPool } from "@clearshade/api/db";
import { organisationOfKeyHash } from "@clearshade/api/events";
import { createChainProvider, isOutage } from "@clearshade/cardano";

import { aiCheckDeps, isAiCheckConfigError } from "../checks/start.js";
import { loadTargets } from "../indexer/targets.js";
import { ConfigError, loadConfig } from "./config.js";
import type { AiCheckJobDeps } from "./jobs.js";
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

  // The AI check: its own pool, as its own role. What it logs are event names, IDs, codes and
  // counts (checks/ai-check.job.ts, checks/register.ts): never a document's text.
  let aiCheck: AiCheckJobDeps | undefined;
  let checkPool: ReturnType<typeof createPool> | undefined;
  if (config.checkDatabaseUrl === undefined) {
    log.warn(
      { alert: "ai-check-not-configured" },
      "WORKER_DATABASE_URL is not set: this worker runs no AI checks, and a check that is started waits in the queue",
    );
  } else {
    checkPool = createPool({ connectionString: config.checkDatabaseUrl });
    const say = (entry: { event: string }) => log.info({ ...entry }, entry.event);
    try {
      aiCheck = {
        deps: aiCheckDeps({ pool: checkPool, db: createDb(checkPool), env: process.env, log: say }),
        log: say,
      };
    } catch (error) {
      if (!isAiCheckConfigError(error)) throw error;
      // The setting's name and what is wrong with it. Never a value.
      process.stderr.write(`The AI check's configuration is not valid: ${error.message}\n`);
      process.exit(1);
    }
  }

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
    ...(aiCheck === undefined ? {} : { aiCheck }),
    ...(config.custodyMasterKey === undefined
      ? {}
      : { webhooks: { masterKey: config.custodyMasterKey, demoMode: config.demoMode } }),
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
      .then(() => checkPool?.end())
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
