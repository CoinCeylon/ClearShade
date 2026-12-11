/**
 * Puts the check worker together (issues #41, #42, #60): the stores in PostgreSQL, the stored
 * documents, the settings from the environment, and the `ai-check` job on the queue.
 *
 * Three things come from the platform's #33, which is not merged yet. They are the first three members
 * of `AiCheckWorkerPorts`, each marked PLUG IN HERE; everything else is built here. The worker's entry
 * point makes its pool (as the role `clearshade_worker`, from `WORKER_DATABASE_URL`), the model client
 * (`createAnthropicModelClient`, which is where the model's API key is read) and those three, and
 * calls `startAiCheckWorker`.
 */
import { randomBytes } from "node:crypto";

import { aiCheckSettingsFromEnv } from "./ai-check.config.js";
import type { AiCheckDeps, AiCheckLogEntry } from "./ai-check.job.js";
import type { ModelClient } from "./extract.js";
import { PgCheckStore, type AppendCheckEvent } from "./pg/check-store.js";
import { StoredDocumentSource, type SealedFiles } from "./pg/document-source.js";
import { PgExtractionCache, PgPageVisibilityCache, type RandomBytes } from "./pg/sealed-cache.js";
import type { SqlPool } from "./pg/sql.js";
import { documentKeyFromEnv, documentStoreFolderFromEnv, sealedFilesIn } from "./pg/storage-config.js";
import { registerAiCheckJob, type AiCheckJobLog, type JobQueue } from "./register.js";
import type { TitleFacts } from "./rules/index.js";

export type AiCheckWorkerPorts = {
  /**
   * PLUG IN HERE (#33): the job queue. For pg-boss, an object whose `work(name, options, handler)`
   * creates the queue `name` with `retryLimit`, `retryDelay` (seconds) and `retryBackoff` from
   * `options`, and calls `handler({ id, data, retryCount })` for each job, letting a throw fail the
   * job so that pg-boss retries it. The option and field names are pg-boss's as I remember them: they
   * were not checked against an installed pg-boss, which this branch does not have.
   */
  queue: JobQueue;
  /**
   * PLUG IN HERE (#33): `appendEvent`. It is given the client of the transaction that stores the
   * report, and the event: `{ audienceOrgId, type: "check.completed", titleId, subjectId, data: {
   * checkId, outcome } }`. It must write through that client, so that the event and the report are
   * stored together or not at all. The worker's role needs INSERT on the events table for it.
   */
  appendEvent: AppendCheckEvent;
  /**
   * PLUG IN HERE (#33): the carrier's issue data of a title and the document commitment in its
   * indexed datum, for rule R11. The worker's role has no right on `titles` yet: grant it SELECT on
   * the columns this reads, with the code that reads them.
   */
  titleFacts: (titleId: string) => Promise<TitleFacts>;

  /** A pool connected as the role `clearshade_worker`. */
  pool: SqlPool;
  /** The model. No model is called until a job runs. */
  model: ModelClient;
  /** The environment (`process.env`). */
  env: Readonly<Record<string, string | undefined>>;
  /** The sealed files. Left out, the folder `DOCUMENT_STORE_DIR`. */
  files?: SealedFiles;
  now?: () => Date;
  random?: RandomBytes;
  log?: (entry: AiCheckLogEntry | AiCheckJobLog) => void;
};

/** Everything the job needs, from the ports and the environment. Throws if a setting cannot be used. */
export function aiCheckDeps(ports: AiCheckWorkerPorts): AiCheckDeps {
  const now = ports.now ?? (() => new Date());
  const random = ports.random ?? randomBytes;
  const settings = aiCheckSettingsFromEnv(ports.env, now());
  const key = documentKeyFromEnv(ports.env);
  const files = ports.files ?? sealedFilesIn(documentStoreFolderFromEnv(ports.env));
  return {
    store: new PgCheckStore(ports.pool, ports.appendEvent),
    documents: new StoredDocumentSource(ports.pool, files, key),
    model: ports.model,
    modelId: settings.modelId,
    allowOtherModels: settings.serverSideFallback,
    cache: new PgExtractionCache(ports.pool, key, random),
    pageCache: new PgPageVisibilityCache(ports.pool, key, random),
    key: settings.key,
    sanctions: settings.sanctions,
    now,
    titleFacts: ports.titleFacts,
    ...(ports.log === undefined ? {} : { log: ports.log }),
  };
}

/** Registers the `ai-check` job. Returns once the queue has taken the handler. */
export async function startAiCheckWorker(ports: AiCheckWorkerPorts): Promise<void> {
  await registerAiCheckJob(ports.queue, aiCheckDeps(ports), ports.log);
}
