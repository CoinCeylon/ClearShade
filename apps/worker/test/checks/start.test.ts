import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Db } from "@clearshade/api/db";
import { afterAll, describe, expect, it } from "vitest";

import { AiCheckConfigError } from "../../src/checks/ai-check.config.js";
import { CheckerKey, CheckerKeyConfigError } from "../../src/checks/checker-key.js";
import { PgCheckStore } from "../../src/checks/pg/check-store.js";
import { StoredDocumentSource } from "../../src/checks/pg/document-source.js";
import { PgExtractionCache, PgPageVisibilityCache } from "../../src/checks/pg/sealed-cache.js";
import type { SqlClient, SqlRows } from "../../src/checks/pg/sql.js";
import {
  DocumentStorageConfigError,
  documentKeyFromEnv,
  documentStoreFolderFromEnv,
  sealedFilesIn,
} from "../../src/checks/pg/storage-config.js";
import { TitleFactsUnavailable } from "../../src/checks/pg/title-facts.js";
import { aiCheckDeps, isAiCheckConfigError, type AiCheckWorkerPorts } from "../../src/checks/start.js";
import { FakeModel } from "./extraction-fixtures.js";
import { FICTIONAL_MANIFEST, NOW } from "./fixtures.js";

/*
 * Keys made here from constants: a checker seed of the bytes 0 to 31 and a document key of 32 bytes of
 * 0x05. Fixed and public: they sign and open nothing real. No database and no model: the pool below
 * answers from a function, and the model is the fake. The worker put together on a real database, with
 * the platform's event feed and a real queue, is in test/platform/ai-check.test.ts.
 */
const SEED = Uint8Array.from({ length: 32 }, (_, index) => index);
const DOCUMENT_KEY = Buffer.alloc(32, 5);
const ENV = {
  CHECKER_ED25519_SECRET: Buffer.from(SEED).toString("hex"),
  DOCUMENT_ENCRYPTION_KEY: DOCUMENT_KEY.toString("base64"),
};

/** A pool that answers from a function and keeps what it was asked. */
function fakePool(answer: (text: string, values?: unknown[]) => Partial<SqlRows<unknown>> = () => ({})) {
  const asked: { text: string; values: unknown[] | undefined }[] = [];
  const pool: SqlClient = {
    query: <R>(text: string, values?: unknown[]) => {
      asked.push({ text: text.replace(/\s+/g, " ").trim(), values });
      const { rows = [], rowCount = null } = answer(text, values);
      return Promise.resolve({ rows: rows as R[], rowCount });
    },
  };
  return { pool, asked };
}

/** A database client that must not be used: putting the worker together opens no transaction. */
const untouchedDb = {
  transaction: () => {
    throw new Error("a transaction was opened");
  },
} as unknown as Db;

const ports = (over: Partial<AiCheckWorkerPorts> = {}): AiCheckWorkerPorts => ({
  pool: fakePool().pool,
  db: untouchedDb,
  model: new FakeModel(),
  env: ENV,
  now: () => NOW,
  ...over,
});

describe("aiCheckDeps: the check put together from its ports and the environment", () => {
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
    // Putting the check together asks the database nothing and calls no model.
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

  it("reads a title's facts from the `titles` table, through the pool it was given", async () => {
    const titleId = "5e".repeat(32);
    const { pool, asked } = fakePool((text) =>
      text.includes("from titles")
        ? {
            rows: [
              {
                status: "active",
                datum: { docCommitment: "d1".repeat(32) },
                blDetails: { vessel: { name: "Demo Voyager" }, voyage: "048W" },
                docSalt: "02".repeat(32),
              },
            ],
          }
        : {},
    );
    const deps = aiCheckDeps(ports({ pool }));
    expect(await deps.titleFacts(titleId)).toEqual({
      vessel: "Demo Voyager",
      voyage: "048W",
      docSalt: "02".repeat(32),
      docCommitment: "d1".repeat(32),
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.values).toEqual([titleId]);
    // A title the table does not have has no facts: the check is not decided on a guess.
    await expect(aiCheckDeps(ports()).titleFacts(titleId)).rejects.toBeInstanceOf(TitleFactsUnavailable);
  });

  it("does not start without a checker key, a document key or, when no model is given, the model's API key", () => {
    const withoutChecker = { DOCUMENT_ENCRYPTION_KEY: ENV.DOCUMENT_ENCRYPTION_KEY };
    expect(() => aiCheckDeps(ports({ env: withoutChecker }))).toThrow(CheckerKeyConfigError);
    const withoutDocuments = { CHECKER_ED25519_SECRET: ENV.CHECKER_ED25519_SECRET };
    expect(() => aiCheckDeps(ports({ env: withoutDocuments }))).toThrow(DocumentStorageConfigError);
    expect(() => aiCheckDeps(ports({ env: { ...ENV, AI_SERVER_SIDE_FALLBACK: "yes" } }))).toThrow(
      AiCheckConfigError,
    );

    // No model was passed in, so the real client would be made: it needs its key, and says which.
    const { model: _fake, ...withoutModel } = ports();
    void _fake;
    for (const env of [ENV, { ...ENV, ANTHROPIC_API_KEY: "" }, { ...ENV, ANTHROPIC_API_KEY: "   " }]) {
      let thrown: unknown;
      try {
        aiCheckDeps({ ...withoutModel, env });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AiCheckConfigError);
      expect((thrown as Error).message).toBe("ANTHROPIC_API_KEY is not set");
    }

    // With AI_PROVIDER=gemini the Gemini key is the one asked for, and the Anthropic key does not stand in.
    for (const env of [
      { ...ENV, AI_PROVIDER: "gemini", ANTHROPIC_API_KEY: "FAKE-ANTHROPIC-KEY" },
      { ...ENV, AI_PROVIDER: "gemini", GEMINI_API_KEY: "  " },
    ]) {
      let thrown: unknown;
      try {
        aiCheckDeps({ ...withoutModel, env });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AiCheckConfigError);
      expect((thrown as Error).message).toBe("GEMINI_API_KEY is not set");
    }
    // With the key, the Gemini client is made. Nothing is sent until a job runs.
    const deps = aiCheckDeps({
      ...withoutModel,
      env: { ...ENV, AI_PROVIDER: "gemini", GEMINI_API_KEY: "FAKE-GEMINI-KEY" },
    });
    expect(deps.modelId).toBe("gemini-3.6-flash");
    expect(deps.allowOtherModels).toBe(false);
  });

  it("names the setting at fault and never quotes a value; start-up can tell these errors from any other", () => {
    for (const env of [
      { ...ENV, DOCUMENT_ENCRYPTION_KEY: Buffer.alloc(31, 5).toString("base64") },
      { ...ENV, CHECKER_ED25519_SECRET: "05".repeat(31) },
      { ...ENV, SANCTIONS_MANIFEST_FILE: FICTIONAL_MANIFEST, SANCTIONS_MATCH_THRESHOLD: "2" },
      { ...ENV, ANTHROPIC_MODEL: "Claude Opus" },
    ]) {
      let thrown: unknown;
      try {
        aiCheckDeps(ports({ env }));
      } catch (error) {
        thrown = error;
      }
      expect(isAiCheckConfigError(thrown)).toBe(true);
      const message = (thrown as Error).message;
      expect(message).not.toBe("");
      for (const value of [env.DOCUMENT_ENCRYPTION_KEY, env.CHECKER_ED25519_SECRET])
        expect(message).not.toContain(value);
    }
    expect(isAiCheckConfigError(new Error("something else"))).toBe(false);
    expect(isAiCheckConfigError(undefined)).toBe(false);
  });

  it("gives its log to the job when there is one", () => {
    const log = () => undefined;
    expect(aiCheckDeps(ports({ log })).log).toBe(log);
    expect("log" in aiCheckDeps(ports())).toBe(false);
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
