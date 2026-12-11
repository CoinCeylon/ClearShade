import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CompletedCheck, type PendingCheck } from "@clearshade/shared";
import { afterAll, describe, expect, it } from "vitest";

import { AiCheckConfigError } from "../../src/checks/ai-check.config.js";
import { CheckerKey, CheckerKeyConfigError } from "../../src/checks/checker-key.js";
import { completeCheck } from "../../src/checks/complete-check.js";
import { PgCheckStore, type AppendCheckEvent } from "../../src/checks/pg/check-store.js";
import { StoredDocumentSource } from "../../src/checks/pg/document-source.js";
import { PgExtractionCache, PgPageVisibilityCache } from "../../src/checks/pg/sealed-cache.js";
import type { SqlClient, SqlPool, SqlRows } from "../../src/checks/pg/sql.js";
import {
  DocumentStorageConfigError,
  documentKeyFromEnv,
  documentStoreFolderFromEnv,
  sealedFilesIn,
} from "../../src/checks/pg/storage-config.js";
import type { JobQueue, QueuedJob } from "../../src/checks/register.js";
import { aiCheckDeps, startAiCheckWorker, type AiCheckWorkerPorts } from "../../src/checks/start.js";
import {
  CheckAlreadyCompleted,
  CheckStatusConflict,
  InMemoryCheckStore,
  type CheckCompletedEvent,
} from "../../src/checks/store.js";
import { FakeModel } from "./extraction-fixtures.js";
import { consistent, FICTIONAL_MANIFEST, NOW, SANCTIONS, TEST_KEY, TITLE, TITLE_ID } from "./fixtures.js";

/*
 * Keys made here from constants: a checker seed of the bytes 0 to 31 and a document key of 32 bytes of
 * 0x05. Fixed and public: they sign and open nothing real. No database, no queue and no model: each is a
 * few lines below.
 */
const SEED = Uint8Array.from({ length: 32 }, (_, index) => index);
const DOCUMENT_KEY = Buffer.alloc(32, 5);
const ENV = {
  CHECKER_ED25519_SECRET: Buffer.from(SEED).toString("hex"),
  DOCUMENT_ENCRYPTION_KEY: DOCUMENT_KEY.toString("base64"),
};
const CHECK_ID = "5e7e0d1b-00c1-4000-8000-000000000001";
const ORG_ID = "5e7e0d1b-00e1-4000-8000-00000000000e";

type Asked = { text: string; values: unknown[] | undefined; through: "pool" | "transaction" };

/**
 * A pool that answers from a function and keeps what it was asked. `connect` gives one client, whose
 * queries are marked as the transaction's.
 */
function fakePool(answer: (text: string, values?: unknown[]) => Partial<SqlRows<unknown>> = () => ({})) {
  const asked: Asked[] = [];
  let released = 0;
  const client = (through: Asked["through"]): SqlClient => ({
    query: <R>(text: string, values?: unknown[]) => {
      asked.push({ text: text.replace(/\s+/g, " ").trim(), values, through });
      const { rows = [], rowCount = null } = answer(text, values);
      return Promise.resolve({ rows: rows as R[], rowCount });
    },
  });
  const pool: SqlPool = {
    ...client("pool"),
    connect: () =>
      Promise.resolve({
        ...client("transaction"),
        release: () => {
          released += 1;
        },
      }),
  };
  return { pool, asked, released: () => released };
}

const noQueue: JobQueue = { work: () => Promise.resolve() };
const ports = (over: Partial<AiCheckWorkerPorts> = {}): AiCheckWorkerPorts => ({
  queue: noQueue,
  appendEvent: () => Promise.resolve(),
  titleFacts: () => Promise.resolve(TITLE),
  pool: fakePool().pool,
  model: new FakeModel(),
  env: ENV,
  now: () => NOW,
  ...over,
});

/** A completed check, made by the job's own step on a store in memory. */
async function completedCheck(): Promise<{ check: CompletedCheck; event: CheckCompletedEvent }> {
  const store = new InMemoryCheckStore();
  const pending: PendingCheck = {
    id: CHECK_ID,
    titleId: TITLE_ID,
    requestedByOrganisationId: ORG_ID,
    createdAt: "2026-12-12T07:59:30.000Z",
    status: "extracted",
    extraction: consistent(),
  };
  store.put(pending);
  const check = await completeCheck(
    { store, key: TEST_KEY, now: () => NOW, sanctions: SANCTIONS },
    { checkId: CHECK_ID, title: TITLE },
  );
  const event = store.events()[0];
  if (event === undefined) throw new Error("no event");
  return { check, event };
}

describe("aiCheckDeps: the worker put together from its ports and the environment", () => {
  it("uses PostgreSQL for the checks, the documents and both caches, and the settings for the rest", () => {
    const { pool, asked } = fakePool();
    const model = new FakeModel();
    const deps = aiCheckDeps(ports({ pool, model }));
    expect(deps.store).toBeInstanceOf(PgCheckStore);
    expect(deps.documents).toBeInstanceOf(StoredDocumentSource);
    expect(deps.cache).toBeInstanceOf(PgExtractionCache);
    expect(deps.pageCache).toBeInstanceOf(PgPageVisibilityCache);
    expect(deps.model).toBe(model);
    expect(deps.modelId).toBe("claude-opus-5-5");
    expect(deps.allowOtherModels).toBe(false);
    expect(deps.sanctions).toBeNull();
    expect(deps.key.publicKey).toEqual(CheckerKey.fromSeed(SEED).publicKey);
    expect(deps.now()).toBe(NOW);
    // The painter is the job's own: nothing replaces it here.
    expect(deps.paintPage).toBeUndefined();
    // Putting the worker together asks the database nothing and calls no model.
    expect(asked).toEqual([]);
    expect(model.calls).toEqual([]);
  });

  it("reads the model, the fallback switch and the sanctions snapshot from the environment", () => {
    const deps = aiCheckDeps(
      ports({
        env: {
          ...ENV,
          ANTHROPIC_MODEL: "claude-sonnet-5-5",
          AI_SERVER_SIDE_FALLBACK: "true",
          SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST,
        },
      }),
    );
    expect(deps.modelId).toBe("claude-sonnet-5-5");
    expect(deps.allowOtherModels).toBe(true);
    expect(deps.sanctions?.listsVersion).toBe("fictional-2026-12-01");
  });

  it("does not start without a checker key or a document key, and never quotes either", () => {
    const withoutChecker = { DOCUMENT_ENCRYPTION_KEY: ENV.DOCUMENT_ENCRYPTION_KEY };
    expect(() => aiCheckDeps(ports({ env: withoutChecker }))).toThrow(CheckerKeyConfigError);
    const withoutDocuments = { CHECKER_ED25519_SECRET: ENV.CHECKER_ED25519_SECRET };
    expect(() => aiCheckDeps(ports({ env: withoutDocuments }))).toThrow(DocumentStorageConfigError);
    expect(() => aiCheckDeps(ports({ env: { ...ENV, AI_SERVER_SIDE_FALLBACK: "yes" } }))).toThrow(
      AiCheckConfigError,
    );

    for (const env of [
      { ...ENV, DOCUMENT_ENCRYPTION_KEY: Buffer.alloc(31, 5).toString("base64") },
      { ...ENV, CHECKER_ED25519_SECRET: "05".repeat(31) },
    ]) {
      let message = "";
      try {
        aiCheckDeps(ports({ env }));
      } catch (error) {
        message = error instanceof Error ? error.message : "";
      }
      expect(message).not.toBe("");
      for (const value of Object.values(env)) expect(message).not.toContain(value);
    }
  });

  it("gives its log to the job when there is one", () => {
    const log = () => undefined;
    expect(aiCheckDeps(ports({ log })).log).toBe(log);
    expect("log" in aiCheckDeps(ports())).toBe(false);
  });
});

describe("startAiCheckWorker", () => {
  it("registers the `ai-check` job on the queue it is given", async () => {
    const taken: { name: string; handler: (job: QueuedJob) => Promise<void> }[] = [];
    const queue: JobQueue = {
      work: (name, _options, handler) => {
        taken.push({ name, handler });
        return Promise.resolve();
      },
    };
    const entries: unknown[] = [];
    await startAiCheckWorker(ports({ queue, log: (entry) => entries.push(entry) }));
    expect(taken.map(({ name }) => name)).toEqual(["ai-check"]);
    // The handler is the real one: a job that is not a check ID is refused through the worker's log.
    await taken[0]?.handler({ id: "job-7", data: { checkId: "x" }, retryCount: 0 });
    expect(entries).toEqual([{ event: "ai-check.job.refused", jobId: "job-7", reason: "bad-payload" }]);
  });

  it("does not register anything when a setting cannot be used", async () => {
    let registered = 0;
    const queue: JobQueue = {
      work: () => {
        registered += 1;
        return Promise.resolve();
      },
    };
    await expect(startAiCheckWorker(ports({ queue, env: {} }))).rejects.toThrow(/is not set$/);
    expect(registered).toBe(0);
  });
});

describe("`check.completed`, appended where the report is stored", () => {
  const updated = (text: string) => (text.includes("update ai_checks") ? { rowCount: 1 } : {});

  it("is appended through the transaction that stores the report, between BEGIN and COMMIT", async () => {
    const { check, event } = await completedCheck();
    const { pool, asked, released } = fakePool(updated);
    const appended: { event: CheckCompletedEvent; after: string[] }[] = [];
    const appendEvent: AppendCheckEvent = (tx, given) => {
      appended.push({ event: given, after: asked.map(({ text }) => text.split(" ")[0] ?? "") });
      return tx.query("insert into the_feed_of_33 values ($1)", [given.subjectId]).then(() => undefined);
    };
    await aiCheckDeps(ports({ pool, appendEvent })).store.complete(check, event);

    expect(appended).toHaveLength(1);
    // Every statement, the event's included, went through the transaction's client and none past it.
    expect(asked.every(({ through }) => through === "transaction")).toBe(true);
    expect(appended[0]?.after).toEqual(["BEGIN", "update"]);
    expect(asked.map(({ text }) => text.split(" ")[0])).toEqual(["BEGIN", "update", "insert", "COMMIT"]);
    expect(released()).toBe(1);

    // The event: the check's ID, the title's ID and the outcome, addressed to the exporter. No more.
    expect(appended[0]?.event).toEqual({
      audienceOrgId: ORG_ID,
      type: "check.completed",
      titleId: TITLE_ID,
      subjectId: CHECK_ID,
      data: { checkId: CHECK_ID, outcome: check.outcome },
    });
    const text = JSON.stringify(appended[0]?.event);
    for (const quote of ["CS-DOL", "48,500", "48500", "Demo", "salt", "INV-"])
      expect(text, quote).not.toContain(quote);
  });

  it("takes the report back when the event cannot be appended", async () => {
    const { check, event } = await completedCheck();
    const { pool, asked, released } = fakePool(updated);
    const store = aiCheckDeps(
      ports({ pool, appendEvent: () => Promise.reject(new Error("the feed is away")) }),
    ).store;
    await expect(store.complete(check, event)).rejects.toThrow("the feed is away");
    expect(asked.map(({ text }) => text.split(" ")[0])).toEqual(["BEGIN", "update", "ROLLBACK"]);
    expect(released()).toBe(1);
  });

  it("appends nothing for a check that already has a report, or is not ready for one", async () => {
    const { check, event } = await completedCheck();
    for (const [status, error] of [
      ["completed", CheckAlreadyCompleted],
      ["queued", CheckStatusConflict],
    ] as const) {
      const { pool, asked } = fakePool((text) =>
        text.includes("update ai_checks") ? { rowCount: 0 } : { rows: [{ status }] },
      );
      let appended = 0;
      const store = aiCheckDeps(
        ports({
          pool,
          appendEvent: () => {
            appended += 1;
            return Promise.resolve();
          },
        }),
      ).store;
      await expect(store.complete(check, event)).rejects.toBeInstanceOf(error);
      expect(appended).toBe(0);
      expect(asked.at(-1)?.text).toBe("ROLLBACK");
    }
  });

  it("stores the signed text itself, and names the statuses a report may follow", async () => {
    const { check, event } = await completedCheck();
    const { pool, asked } = fakePool(updated);
    await aiCheckDeps(ports({ pool })).store.complete(check, event);
    const update = asked.find(({ text }) => text.startsWith("update ai_checks"));
    expect(update?.text).toContain("where id = $1 and status in ('extracted', 'needs_review')");
    expect(update?.values?.[0]).toBe(CHECK_ID);
    expect(update?.values).toContain(check.reportCanonical);
    expect(update?.values).toContain(check.signature);
    expect(update?.values).toContain(TEST_KEY.publicKeyHex);
  });
});

describe("the settings for stored documents", () => {
  const folder = mkdtempSync(join(tmpdir(), "cs-worker-documents-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("reads the document key as base64 or base64url, exactly 32 bytes, with its version", () => {
    expect(documentKeyFromEnv(ENV)).toEqual({ bytes: Uint8Array.from(DOCUMENT_KEY), version: 1 });
    const mixed = Buffer.from(Uint8Array.from({ length: 32 }, (_, index) => 251 + (index % 5)));
    for (const text of [
      mixed.toString("base64"),
      mixed.toString("base64url"),
      `  ${mixed.toString("base64")}\n`,
    ])
      expect(documentKeyFromEnv({ DOCUMENT_ENCRYPTION_KEY: text }).bytes).toEqual(Uint8Array.from(mixed));
    expect(documentKeyFromEnv({ ...ENV, DOCUMENT_ENCRYPTION_KEY_VERSION: "3" }).version).toBe(3);
    expect(documentKeyFromEnv({ ...ENV, DOCUMENT_ENCRYPTION_KEY_VERSION: "" }).version).toBe(1);
  });

  it.each([
    ["missing", undefined, "DOCUMENT_ENCRYPTION_KEY is not set"],
    ["empty", "  ", "DOCUMENT_ENCRYPTION_KEY is not set"],
    [
      "31 bytes",
      Buffer.alloc(31, 5).toString("base64"),
      "DOCUMENT_ENCRYPTION_KEY must be exactly 32 bytes in base64",
    ],
    [
      "33 bytes",
      Buffer.alloc(33, 5).toString("base64"),
      "DOCUMENT_ENCRYPTION_KEY must be exactly 32 bytes in base64",
    ],
    ["hex", "05".repeat(32), "DOCUMENT_ENCRYPTION_KEY must be exactly 32 bytes in base64"],
    ["not base64", "this is not a key!", "DOCUMENT_ENCRYPTION_KEY must be exactly 32 bytes in base64"],
  ])("refuses a key that is %s, without quoting it", (_name, value, message) => {
    let thrown: unknown;
    try {
      documentKeyFromEnv({ DOCUMENT_ENCRYPTION_KEY: value });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DocumentStorageConfigError);
    expect((thrown as Error).message).toBe(message);
  });

  it.each(["0", "-1", "1.5", "one", "1e3", "10000000"])("refuses the key version %s", (version) => {
    expect(() => documentKeyFromEnv({ ...ENV, DOCUMENT_ENCRYPTION_KEY_VERSION: version })).toThrow(
      "DOCUMENT_ENCRYPTION_KEY_VERSION must be a whole number from 1",
    );
  });

  it("finds the folder as the API does: from the repository root unless it is absolute", () => {
    expect(documentStoreFolderFromEnv({}, "/srv/clearshade")).toBe(
      resolve("/srv/clearshade/.data/documents"),
    );
    expect(documentStoreFolderFromEnv({ DOCUMENT_STORE_DIR: "var/docs" }, "/srv/clearshade")).toBe(
      resolve("/srv/clearshade/var/docs"),
    );
    expect(documentStoreFolderFromEnv({ DOCUMENT_STORE_DIR: " /mnt/documents/ " }, "/srv/clearshade")).toBe(
      resolve("/mnt/documents"),
    );
    // Left to itself, the root is this repository: the folder that holds `apps/worker`.
    expect(documentStoreFolderFromEnv({})).toBe(resolve(import.meta.dirname, "../../../../.data/documents"));
  });

  it("reads a sealed file by its document ID, and takes nothing else for a name", async () => {
    const id = "d0c00000-0000-4000-8000-000000000001";
    mkdirSync(join(folder, "d0"), { recursive: true });
    writeFileSync(join(folder, "d0", `${id}.sealed`), Uint8Array.of(1, 2, 3));
    const files = sealedFilesIn(folder);
    expect(await files.read(id)).toEqual(Uint8Array.of(1, 2, 3));
    await expect(files.read("d0c00000-0000-4000-8000-000000000002")).rejects.toThrow();
    for (const name of ["", "../d0/x", `${id}/../${id}`, id.toUpperCase(), `${id}.sealed`, "d0"])
      await expect(files.read(name), name).rejects.toThrow("not a storage key");
  });
});
