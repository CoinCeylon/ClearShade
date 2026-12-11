/*
 * Starting and stopping the worker (issue #33, step 1). `startWorker` takes everything it talks to
 * as arguments (the database, the chain reader, the queue), so a test starts a whole worker with a
 * fake chain. `main.ts` is the process around it.
 *
 * Stopping: the queue stops taking jobs and waits for the one that is running, then the health
 * server closes. The caller closes the database pool afterwards, so a running job can still write.
 */
import type { Server } from "node:http";

import type { ChainReader } from "@clearshade/api/chain";
import { sql, type Db } from "@clearshade/api/db";

import type { IndexerReport } from "../indexer/run.js";
import type { IndexTargets } from "../indexer/targets.js";
import type { OrganisationOfKeyHash } from "../indexer/titles.js";
import { healthServer, type Readiness } from "./health.js";
import { jobDefinitions, registerJobs, type AiCheckJobDeps, type JobDefinition } from "./jobs.js";
import type { Log } from "./logger.js";
import type { JobQueue } from "./queue.js";
import type { Submitter } from "../submit/submit.js";

export type WorkerOptions = {
  db: Db;
  chain: ChainReader;
  queue: JobQueue;
  targets: IndexTargets;
  log: Log;
  organisationOfKeyHash: OrganisationOfKeyHash;
  confirmationDepth: number;
  pollSeconds: number;
  rollbackWindowBlocks: number;
  /** The AI check's stores, keys and model (`checks/start.ts`). Left out: `ai-check` is not registered. */
  aiCheck?: AiCheckJobDeps;
  /** Where the health server listens. Left out: no health server (tests that do not need one). */
  health?: { port: number; host: string };
  /** The node signed transactions are handed to (`tx-submit`). Left out, nothing is submitted. */
  submitter?: Submitter;
  /** Sealed webhook secrets. Left out, nothing is delivered and the feed is unchanged. */
  webhooks?: { masterKey: Buffer; demoMode: boolean };
  /** Jobs besides the worker's own. A test adds one to watch it run. */
  extraJobs?: JobDefinition[];
};

export type RunningWorker = {
  readiness: Readiness;
  health: Server | null;
  /** Stops taking jobs, waits for the running one (up to the timeout), closes the health server. */
  stop(options?: { timeoutMs?: number }): Promise<void>;
};

export async function startWorker(options: WorkerOptions): Promise<RunningWorker> {
  const { db, queue, log, targets } = options;
  let lastRun: IndexerReport | null = null;
  let queueStarted = false;
  let stopping = false;

  if (targets.title === null)
    // Said once, here, and in /readyz for as long as it is so.
    log.warn(
      { alert: "title-not-deployed", network: targets.network },
      "the deployment file has no title validator: indexing the registry only, until a restart after it is deployed",
    );

  const readiness: Readiness = {
    database: async () => {
      await db.execute(sql`select 1`);
      return true;
    },
    queueStarted: () => queueStarted,
    stopping: () => stopping,
    indexer: () => ({
      registry: targets.registry === null ? "not-deployed" : "indexing",
      titles: targets.title === null ? "not-deployed" : "indexing",
      lastRun,
    }),
  };

  await queue.start();
  queueStarted = true;
  const jobs = [
    ...jobDefinitions({
      db,
      chain: options.chain,
      targets,
      log,
      organisationOfKeyHash: options.organisationOfKeyHash,
      rollbackWindowBlocks: options.rollbackWindowBlocks,
      confirmationDepth: options.confirmationDepth,
      pollSeconds: options.pollSeconds,
      ...(options.submitter === undefined ? {} : { submitter: options.submitter }),
      queue,
      ...(options.aiCheck === undefined ? {} : { aiCheck: options.aiCheck }),
      ...(options.webhooks === undefined ? {} : { webhooks: options.webhooks }),
      onRun: (report) => {
        lastRun = report;
      },
    }),
    ...(options.extraJobs ?? []),
  ];
  await registerJobs(queue, jobs, log);

  let health: Server | null = null;
  if (options.health !== undefined) {
    const server = healthServer(readiness);
    const { port, host } = options.health;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    health = server;
  }
  log.info({ jobs: jobs.map((job) => job.name), titles: readiness.indexer().titles }, "worker started");

  return {
    readiness,
    health,
    async stop({ timeoutMs = 25_000 } = {}) {
      if (stopping) return;
      stopping = true;
      log.info({}, "stopping: no new jobs; waiting for the running one");
      await queue.stop({ timeoutMs });
      queueStarted = false;
      if (health !== null) {
        const server = health;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      log.info({}, "stopped");
    },
  };
}
