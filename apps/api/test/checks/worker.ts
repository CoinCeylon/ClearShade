/*
 * The check worker, put together for the API's tests from the worker's own source: its stores in the
 * test database (as the role `clearshade_worker`), the sealed files of the test folder, the fictional
 * sanctions list, the test checker key (32 bytes of 0x01) and a model that answers from the
 * hand-written stand-ins. No model is called anywhere.
 *
 * `testWorker` hands jobs to the job's handler directly. The worker's own runtime on real pg-boss is
 * tested in the worker's package (apps/worker/test/platform/ai-check.test.ts): the runtime imports
 * the API as a built package, which the API's own tests cannot do.
 */
import type { AiCheckDeps, AiCheckLogEntry } from "../../../worker/src/checks/ai-check.job.js";
import type { ModelClient } from "../../../worker/src/checks/extract.js";
import { PgCheckStore, type AppendCheckEvent } from "../../../worker/src/checks/pg/check-store.js";
import { StoredDocumentSource } from "../../../worker/src/checks/pg/document-source.js";
import {
  PgExtractionCache,
  PgPageVisibilityCache,
  type SealingKey,
} from "../../../worker/src/checks/pg/sealed-cache.js";
import { sealedFilesIn } from "../../../worker/src/checks/pg/storage-config.js";
import {
  registerAiCheckJob,
  type AiCheckJobLog,
  type JobQueue,
  type QueuedJob,
} from "../../../worker/src/checks/register.js";
import type { CheckCompletedEvent } from "../../../worker/src/checks/store.js";
import type { TitleFacts } from "../../../worker/src/checks/rules/index.js";
import { NOW, SANCTIONS, TEST_KEY } from "../../../worker/test/checks/fixtures.js";
import { paintUnhurried } from "../../../worker/test/checks/slow-machine.js";
import { DOCUMENT_KEY, type World } from "./harness.js";

export const WORKER_DOCUMENT_KEY: SealingKey = { bytes: Uint8Array.from(DOCUMENT_KEY), version: 1 };
export const CHECKER_PUBLIC_KEY = TEST_KEY.publicKeyHex;
export const MODEL_ID = "claude-opus-5-5";

/** Fixed bytes for the IVs of cache entries, different on every call. For tests only. */
export function countingBytes(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from({ length: size }, (_unused, index) => (call * 13 + index * 17 + 9) % 256);
  };
}

export type WorkerOptions = { appendEvent?: AppendCheckEvent; key?: SealingKey };

export type TestWorkerParts = {
  deps: AiCheckDeps;
  store: PgCheckStore;
  events: CheckCompletedEvent[];
  log: (AiCheckLogEntry | AiCheckJobLog)[];
};

/** Everything the job needs, on the world's database as the worker's role. */
export function workerParts(
  world: World,
  model: ModelClient,
  title: TitleFacts,
  options: WorkerOptions = {},
): TestWorkerParts {
  const pool = world.database.worker;
  const key = options.key ?? WORKER_DOCUMENT_KEY;
  const events: CheckCompletedEvent[] = [];
  const log: (AiCheckLogEntry | AiCheckJobLog)[] = [];
  const store = new PgCheckStore(
    pool,
    options.appendEvent ??
      ((_tx, event) => {
        events.push(event);
        return Promise.resolve();
      }),
  );
  const random = countingBytes();
  const deps: AiCheckDeps = {
    store,
    documents: new StoredDocumentSource(pool, sealedFilesIn(world.folder), key),
    model,
    modelId: MODEL_ID,
    cache: new PgExtractionCache(pool, key, random),
    pageCache: new PgPageVisibilityCache(pool, key, random),
    paintPage: paintUnhurried,
    key: TEST_KEY,
    sanctions: SANCTIONS,
    now: () => NOW,
    titleFacts: () => Promise.resolve(title),
    log: (entry) => log.push(entry),
  };
  return { deps, store, events, log };
}

export type TestWorker = TestWorkerParts & {
  /** Runs the queued jobs through the registered handler, as a queue would, with its retries. */
  drain(checkIds: readonly string[]): Promise<void>;
};

export async function testWorker(
  world: World,
  model: ModelClient,
  title: TitleFacts,
  options: WorkerOptions = {},
): Promise<TestWorker> {
  const parts = workerParts(world, model, title, options);

  // A queue of the smallest kind: it keeps the handler, and `drain` calls it as pg-boss would.
  let handler: ((job: QueuedJob) => Promise<void>) | undefined;
  let retryLimit = 0;
  const queue: JobQueue = {
    work: (_name, retry, registered) => {
      handler = registered;
      retryLimit = retry.retryLimit;
      return Promise.resolve();
    },
  };
  await registerAiCheckJob(queue, parts.deps, (entry) => parts.log.push(entry));

  return {
    ...parts,
    drain: async (checkIds) => {
      if (handler === undefined) throw new Error("no handler was registered");
      for (const [index, checkId] of checkIds.entries())
        for (let retryCount = 0; retryCount <= retryLimit; retryCount++) {
          try {
            await handler({ id: `job-${index}`, data: { checkId }, retryCount });
            break;
          } catch {
            // The queue would wait and run it again.
          }
        }
    },
  };
}
