/**
 * Puts the AI check together for the worker (issues #41, #42, #60): the stores in PostgreSQL, the
 * stored documents, the title's facts, the event feed and the settings from the environment. The
 * result goes into the worker's list of jobs (`src/runtime/jobs.ts`, through `main.ts`).
 *
 * The check has a database role of its own, `clearshade_worker` (`WORKER_DATABASE_URL`). It may read
 * checks, documents and what R11 needs of a title (never the bill number or its salt), write
 * extractions, signed reports and the two caches, and append an event: apps/api/drizzle/0005 and 0006
 * say exactly what.
 * The rest of the worker (the indexer, the queue) uses the platform's runtime role and has no
 * checker key.
 */
import { randomBytes } from "node:crypto";

import { sql, type Db } from "@clearshade/api/db";
import { appendEvent } from "@clearshade/api/events";

import { AiCheckConfigError, aiCheckSettingsFromEnv } from "./ai-check.config.js";
import type { AiCheckDeps, AiCheckLogEntry } from "./ai-check.job.js";
import { createAnthropicModelClient } from "./anthropic-client.js";
import { createGeminiModelClient } from "./gemini-client.js";
import { CheckerKeyConfigError } from "./checker-key.js";
import type { ModelClient } from "./extract.js";
import { checkCompletedAppender } from "./pg/check-event.js";
import { PgCheckStore } from "./pg/check-store.js";
import { StoredDocumentSource, type SealedFiles } from "./pg/document-source.js";
import { PgExtractionCache, PgPageVisibilityCache, type RandomBytes } from "./pg/sealed-cache.js";
import type { SqlClient } from "./pg/sql.js";
import {
  documentKeyFromEnv,
  DocumentStorageConfigError,
  documentStoreFolderFromEnv,
  sealedFilesIn,
} from "./pg/storage-config.js";
import { titleFactsFromDatabase } from "./pg/title-facts.js";
import { drizzleTransactions } from "./pg/transactions.js";
import type { AiCheckJobLog } from "./register.js";
import { SanctionsSnapshotError } from "./sanctions/snapshot.js";

export const MODEL_API_KEY_ENV = "ANTHROPIC_API_KEY";
export const GEMINI_API_KEY_ENV = "GEMINI_API_KEY";

export type AiCheckWorkerPorts = {
  /** A pool connected as the role `clearshade_worker`. */
  pool: SqlClient;
  /** The typed client over that same pool: the report and its event are stored in one of its transactions. */
  db: Db;
  /** The environment (`process.env`). */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * The model. Left out, the real client of `AI_PROVIDER`, with the API key from `ANTHROPIC_API_KEY`
   * or `GEMINI_API_KEY`. Nothing is
   * sent until a job runs. Every test gives a fake.
   */
  model?: ModelClient;
  /** The sealed files. Left out, the folder `DOCUMENT_STORE_DIR`. */
  files?: SealedFiles;
  now?: () => Date;
  random?: RandomBytes;
  log?: (entry: AiCheckLogEntry | AiCheckJobLog) => void;
};

/** True for an error that says a setting of the check is missing or wrong. Its message names the setting, never a value. */
export function isAiCheckConfigError(error: unknown): error is Error {
  return (
    error instanceof AiCheckConfigError ||
    error instanceof CheckerKeyConfigError ||
    error instanceof DocumentStorageConfigError ||
    error instanceof SanctionsSnapshotError
  );
}

/** Everything the job needs, from the ports and the environment. Throws if a setting cannot be used. */
export function aiCheckDeps(ports: AiCheckWorkerPorts): AiCheckDeps {
  const now = ports.now ?? (() => new Date());
  const random = ports.random ?? randomBytes;
  const settings = aiCheckSettingsFromEnv(ports.env, now());
  const key = documentKeyFromEnv(ports.env);
  const files = ports.files ?? sealedFilesIn(documentStoreFolderFromEnv(ports.env));
  let model = ports.model;
  if (model === undefined) {
    const keyEnv = settings.provider === "gemini" ? GEMINI_API_KEY_ENV : MODEL_API_KEY_ENV;
    const apiKey = ports.env[keyEnv]?.trim() ?? "";
    if (apiKey === "") throw new AiCheckConfigError(`${keyEnv} is not set`);
    model =
      settings.provider === "gemini"
        ? createGeminiModelClient({ apiKey, model: settings.modelId })
        : createAnthropicModelClient({
            apiKey,
            model: settings.modelId,
            serverSideFallback: settings.serverSideFallback,
          });
  }
  return {
    // The report and `check.completed` go into one transaction, the event through the platform's own
    // `appendEvent`, which checks an event's data before it writes.
    store: new PgCheckStore(
      ports.pool,
      drizzleTransactions(ports.db, sql),
      checkCompletedAppender(appendEvent),
    ),
    documents: new StoredDocumentSource(ports.pool, files, key),
    model,
    modelId: settings.modelId,
    allowOtherModels: settings.serverSideFallback,
    cache: new PgExtractionCache(ports.pool, key, random),
    pageCache: new PgPageVisibilityCache(ports.pool, key, random),
    key: settings.key,
    sanctions: settings.sanctions,
    now,
    titleFacts: titleFactsFromDatabase(ports.pool),
    ...(ports.log === undefined ? {} : { log: ports.log }),
  };
}
