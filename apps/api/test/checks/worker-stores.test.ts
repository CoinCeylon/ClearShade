import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CompletedCheck, hex, sha256, utf8, verifyCheckReport } from "@clearshade/shared";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createDb } from "../../src/db/client.js";
import { appendEvent, EventRefused } from "../../src/events/append.js";
import { completeCheck } from "../../../worker/src/checks/complete-check.js";
import type { ExtractionCacheKey } from "../../../worker/src/checks/extraction-cache.js";
import { checkedPage, type PageCacheKey } from "../../../worker/src/checks/page-cache.js";
import { PgCheckStore } from "../../../worker/src/checks/pg/check-store.js";
import { StoredDocumentError, StoredDocumentSource } from "../../../worker/src/checks/pg/document-source.js";
import {
  PgExtractionCache,
  PgPageVisibilityCache,
  type SealingKey,
} from "../../../worker/src/checks/pg/sealed-cache.js";
import { sealedFilesIn } from "../../../worker/src/checks/pg/storage-config.js";
import { drizzleTransactions } from "../../../worker/src/checks/pg/transactions.js";
import {
  CheckAlreadyCompleted,
  CheckNotFound,
  CheckStatusConflict,
  type CheckCompletedEvent,
} from "../../../worker/src/checks/store.js";
import { WITHHELD_MARK } from "../../../worker/src/checks/text-layer.js";
import type { PageVisibility } from "../../../worker/src/checks/visibility.js";
import { consistent, NOW, SANCTIONS, TEST_KEY, TITLE } from "../../../worker/test/checks/fixtures.js";
import { SLOW_MACHINE_MS } from "../../../worker/test/checks/slow-machine.js";
import { findTestDatabase } from "../db/harness.js";
import {
  checkApp,
  checkWorld,
  exporter,
  BL_SALT,
  OTHER_DOCUMENT_KEY,
  OTHER_TITLE_ID,
  TITLE_ID,
  upload,
  type World,
} from "./harness.js";
import { appendToRealFeed, countingBytes, WORKER_DOCUMENT_KEY, type CheckEventAppender } from "./worker.js";

/*
 * The check worker's stores, against a real PostgreSQL and as the worker's own role
 * (`clearshade_worker`): the check store, the stored documents, and the two sealed caches.
 * The checks are made the way the API makes them, and the documents are uploaded through the API.
 * No model is called and no page is painted here.
 */
// Creating the database and sealing four documents is the slow part. CI gives each test 30 seconds
// and each hook 10; on a loaded runner the hook is the one that runs out.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS, hookTimeout: SLOW_MACHINE_MS });

const found = await findTestDatabase();

const TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;
const MARK = "CS-DOL-000123 planted in a fictional file";
const file = (type: string) => utf8(`%PDF-1.7\n% a fictional ${type} of Demo Tea Exporters. ${MARK}\n`);
const NO_CHECK = "5e7e0d1b-00c9-4000-8000-000000000009";
const OTHER_KEY: SealingKey = { bytes: Uint8Array.from(OTHER_DOCUMENT_KEY), version: 1 };

describe.skipIf(!found.ok)("the check worker's stores in PostgreSQL", () => {
  let world: World;
  const uploaded: Record<string, { documentId: string; sha256: string }> = {};
  const fed: CheckCompletedEvent[] = [];

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
    const api = await checkApp(world);
    try {
      const who = await exporter(api.app);
      for (const type of TYPES) {
        const response = await upload(api.app, who, TITLE_ID, type, file(type));
        expect(response.statusCode, type).toBe(201);
        uploaded[type] = response.json();
      }
    } finally {
      await api.app.close();
    }
  });
  afterAll(async () => {
    await world?.cleanUp();
  });
  afterEach(() => {
    fed.length = 0;
  });

  // The pools exist once `beforeAll` has run, so each is reached through the world when it is used.
  const as = (role: "admin" | "worker" | "app") => ({
    query: (text: string, values?: unknown[]) =>
      world.database[role].query<Record<string, unknown>>(text, values),
  });
  const admin = as("admin");
  const worker = as("worker");
  const app = as("app");

  /** The platform's own `appendEvent`, as the worker binds it, on the real `events` table. */
  const appendToFeed: CheckEventAppender = async (tx, event) => {
    await appendToRealFeed(tx, event);
    fed.push(event);
  };
  /** The store as `start.ts` builds it: on the worker's pool, with Drizzle's transactions over the same pool. */
  const storeWith = (append: CheckEventAppender = appendToFeed) =>
    new PgCheckStore(
      world.database.worker,
      drizzleTransactions(createDb(world.database.worker), sql),
      append,
    );
  const feed = async () =>
    (await admin.query("select audience_org_id, type, title_id, subject_id, data from events order by id"))
      .rows;
  const emptyFeed = () => admin.query("delete from events");

  /** A check made as the API makes one: its own role, the four columns it may set, and the documents. */
  const newCheck = async (): Promise<string> => {
    const made = await app.query(
      "insert into ai_checks (title_id, requested_by, organisation_id, created_at) values ($1, $2, $3, $4) returning id",
      [TITLE_ID, world.exporterUserId, world.org["demo-tea-exports"], "2026-12-12T07:59:00.000Z"],
    );
    const id = (made.rows[0] as { id: string }).id;
    for (const type of TYPES)
      await app.query(
        "insert into ai_check_documents (check_id, document_id, type, sha256) values ($1, $2, $3, $4)",
        [id, uploaded[type]?.documentId, type, uploaded[type]?.sha256],
      );
    return id;
  };
  const rowOf = async (id: string) =>
    (await admin.query("select * from ai_checks where id = $1", [id])).rows[0] as Record<string, unknown>;
  /** A check that has its extraction and waits for the rules. */
  const extracted = async (store = storeWith()) => {
    const id = await newCheck();
    await store.markExtracting(id);
    await store.saveExtraction(id, consistent(), "extracted");
    return id;
  };
  const finish = (store: ReturnType<typeof storeWith>, checkId: string, now: Date = NOW) =>
    completeCheck({ store, key: TEST_KEY, now: () => now, sanctions: SANCTIONS }, { checkId, title: TITLE });

  describe("PgCheckStore", () => {
    it("reads a check the API made, and an unknown ID is no check", async () => {
      const store = storeWith();
      const id = await newCheck();
      expect(await store.get(id)).toEqual({
        id,
        titleId: TITLE_ID,
        requestedByOrganisationId: world.org["demo-tea-exports"],
        createdAt: "2026-12-12T07:59:00.000Z",
        status: "queued",
        extraction: null,
      });
      expect(await store.get(NO_CHECK)).toBeUndefined();
    });

    it("lists the documents the check was started on, with the hash each had", async () => {
      const store = storeWith();
      const id = await newCheck();
      const documents = await store.documentsOf(id);
      expect(documents).toHaveLength(4);
      expect(new Set(documents.map((document) => document.type))).toEqual(new Set(TYPES));
      for (const document of documents)
        expect(document).toEqual({
          documentId: uploaded[document.type]?.documentId,
          type: document.type,
          sha256: hex(sha256(file(document.type))),
        });
      await expect(store.documentsOf(NO_CHECK)).rejects.toBeInstanceOf(CheckNotFound);
    });

    it("moves a check queued, extracting, extracted, and refuses a step out of order", async () => {
      const store = storeWith();
      const id = await newCheck();
      // Not before the job has taken the check.
      await expect(store.saveExtraction(id, consistent(), "extracted")).rejects.toBeInstanceOf(
        CheckStatusConflict,
      );
      expect((await rowOf(id)).extraction).toBeNull();

      await store.markExtracting(id);
      // A retry of the job takes it again.
      await store.markExtracting(id);
      expect((await store.get(id))?.status).toBe("extracting");

      // An extraction of another shape is refused before the database is asked.
      await expect(
        store.saveExtraction(id, { documents: "TOTAL USD 10.00" } as never, "extracted"),
      ).rejects.toThrow();
      await expect(store.saveExtraction(id, consistent(), "completed" as never)).rejects.toBeInstanceOf(
        CheckStatusConflict,
      );
      expect((await rowOf(id)).status).toBe("extracting");

      await store.saveExtraction(id, consistent(), "needs_review");
      const saved = await store.get(id);
      expect(saved?.status).toBe("needs_review");
      expect(saved?.extraction).toEqual(consistent());
      // Extracted once: the job does not go back.
      await expect(store.markExtracting(id)).rejects.toBeInstanceOf(CheckStatusConflict);
      await expect(store.saveExtraction(id, consistent(), "extracted")).rejects.toBeInstanceOf(
        CheckStatusConflict,
      );
      await expect(store.markExtracting(NO_CHECK)).rejects.toBeInstanceOf(CheckNotFound);
    });

    it("keeps a failure as a short code, never as a sentence", async () => {
      const store = storeWith();
      const id = await newCheck();
      await store.markExtracting(id);
      await store.fail(id, "rate_limit_error");
      expect(await rowOf(id)).toMatchObject({ status: "failed", error_type: "rate_limit_error" });
      await store.fail(id, "the model said: TOTAL USD 48,500.00 for Demo Importer GmbH");
      expect(await rowOf(id)).toMatchObject({ status: "failed", error_type: "unknown-error" });
      await store.fail(id, "x".repeat(81));
      expect((await rowOf(id)).error_type).toBe("unknown-error");
      expect((await store.get(id))?.status).toBe("failed");
      await expect(store.fail(NO_CHECK, "no-documents")).rejects.toBeInstanceOf(CheckNotFound);
    });

    it("stores the signed report and the event together, and reads the check back as it was signed", async () => {
      const store = storeWith();
      const id = await extracted(store);
      const completed = await finish(store, id);

      const read = await store.get(id);
      expect(read).toEqual(completed);
      expect(CompletedCheck.parse(read).status).toBe("completed");
      const row = await rowOf(id);
      // The text that was signed is kept character for character; the parsed copy is the same report.
      expect(row.report_canonical).toBe(completed.reportCanonical);
      expect(row.report_json).toEqual(JSON.parse(completed.reportCanonical));
      expect(row).toMatchObject({
        status: "completed",
        outcome: completed.outcome,
        report_hash: completed.reportHash,
        signature: completed.signature,
        signer_public_key: TEST_KEY.publicKeyHex,
        ruleset_version: completed.rulesetVersion,
        model_id: completed.model,
        error_type: null,
      });
      expect((row.completed_at as Date).toISOString()).toBe(NOW.toISOString());
      expect(
        verifyCheckReport(
          {
            canonical: row.report_canonical as string,
            reportHash: row.report_hash as string,
            signature: row.signature as string,
          },
          TEST_KEY.publicKeyHex,
        ).ok,
      ).toBe(true);

      // The event: who it is for, the title, the check and the outcome. Nothing a document says.
      const event = {
        audienceOrgId: world.org["demo-tea-exports"],
        type: "check.completed",
        titleId: TITLE_ID,
        subjectId: id,
        data: { checkId: id, titleId: TITLE_ID, outcome: completed.outcome },
      };
      expect(Object.keys(event.data)).toEqual(["checkId", "titleId", "outcome"]);
      expect(fed).toEqual([event]);
      expect(await feed()).toEqual([
        {
          audience_org_id: event.audienceOrgId,
          type: "check.completed",
          title_id: TITLE_ID,
          subject_id: id,
          data: event.data,
        },
      ]);
      await emptyFeed();
    });

    it("stores neither when the event cannot be appended: the check stays as it was", async () => {
      // The event is written, and then the feed fails: the row it wrote must go with the report.
      const failing = storeWith(async (tx, event) => {
        await appendToFeed(tx, event);
        throw new Error("the feed is away");
      });
      const id = await extracted(failing);
      await expect(finish(failing, id)).rejects.toThrow("the feed is away");
      expect(await rowOf(id)).toMatchObject({
        status: "extracted",
        report_canonical: null,
        report_hash: null,
        signature: null,
        completed_at: null,
      });
      expect(await feed()).toEqual([]);

      // The job runs again: now both are stored, once.
      const store = storeWith();
      fed.length = 0;
      await finish(store, id);
      expect((await rowOf(id)).status).toBe("completed");
      expect(await feed()).toHaveLength(1);
      await emptyFeed();
    });

    it("stores no report when the feed refuses the event: anything but this check, its title, its outcome and its organisation", async () => {
      const id = await extracted();
      // Each of these hands the platform's `appendEvent` something `check.completed` must not carry.
      const attempts: [string, CheckEventAppender][] = [
        [
          "an amount beside the three fields",
          (tx, event) =>
            appendEvent(tx, { ...event, data: { ...event.data, total: "USD 48,500.00" } }).then(
              () => undefined,
            ),
        ],
        [
          "the title's salt in place of its ID",
          (tx, event) =>
            appendEvent(tx, { ...event, data: { ...event.data, titleId: BL_SALT } }).then(() => undefined),
        ],
        [
          "an outcome that is a sentence",
          (tx, event) =>
            appendEvent(tx, {
              ...event,
              data: { ...event.data, outcome: "pass: Demo Importer GmbH, CS-DOL-000123" },
            }).then(() => undefined),
        ],
        [
          "the salt as the event's own title too",
          (tx, event) =>
            appendEvent(tx, { ...event, titleId: BL_SALT, data: { ...event.data, titleId: BL_SALT } }).then(
              () => undefined,
            ),
        ],
        [
          "another title, which exists",
          (tx, event) =>
            appendEvent(tx, {
              ...event,
              titleId: OTHER_TITLE_ID,
              data: { ...event.data, titleId: OTHER_TITLE_ID },
            }).then(() => undefined),
        ],
        [
          "an outcome that is not the report's",
          (tx, event) =>
            appendEvent(tx, { ...event, data: { ...event.data, outcome: "fail" } }).then(() => undefined),
        ],
        [
          "a check that does not exist",
          (tx, event) =>
            appendEvent(tx, {
              ...event,
              subjectId: NO_CHECK,
              data: { ...event.data, checkId: NO_CHECK },
            }).then(() => undefined),
        ],
        [
          "another organisation as the one to tell",
          (tx, event) =>
            appendEvent(tx, { ...event, audienceOrgId: world.org["other-exports"] ?? "" }).then(
              () => undefined,
            ),
        ],
        [
          "a subject that is not the check",
          (tx, event) => appendEvent(tx, { ...event, subjectId: "CS-DOL-000123" }).then(() => undefined),
        ],
      ];
      for (const [name, append] of attempts) {
        const refused = await finish(storeWith(append), id).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refused, name).toBeInstanceOf(EventRefused);
        expect((await rowOf(id)).status, name).toBe("extracted");
        expect(await feed(), name).toEqual([]);
      }
      // As the worker binds it, the same check completes and the feed takes the event.
      await finish(storeWith(), id);
      expect((await rowOf(id)).status).toBe("completed");
      expect(await feed()).toHaveLength(1);
      await emptyFeed();
    });

    it("completes a check once: a second report is refused and nothing of the first changes", async () => {
      const store = storeWith();
      const id = await extracted(store);
      const first = await finish(store, id);
      const before = await rowOf(id);

      // Another report for the same check, signed a minute later.
      const later = CompletedCheck.parse({
        ...first,
        completedAt: new Date(NOW.getTime() + 60_000).toISOString(),
      });
      await expect(
        store.complete(later, {
          audienceOrgId: first.requestedByOrganisationId,
          type: "check.completed",
          titleId: first.titleId,
          subjectId: id,
          data: { checkId: id, titleId: first.titleId, outcome: first.outcome },
        }),
      ).rejects.toBeInstanceOf(CheckAlreadyCompleted);
      expect(await rowOf(id)).toEqual(before);
      expect(await feed()).toHaveLength(1);

      // The job's own step, run again after a retry, returns the stored report and signs nothing.
      expect(await finish(store, id, new Date(NOW.getTime() + 120_000))).toEqual(first);
      expect(await rowOf(id)).toEqual(before);
      expect(await feed()).toHaveLength(1);

      // And no other step of the job touches a completed check.
      for (const step of [
        () => store.markExtracting(id),
        () => store.saveExtraction(id, consistent(), "extracted"),
        () => store.fail(id, "too-late"),
      ])
        await expect(step()).rejects.toBeInstanceOf(CheckStatusConflict);
      expect(await rowOf(id)).toEqual(before);
      await emptyFeed();
    });

    it("two runs that finish at the same moment store one report and one event", async () => {
      const store = storeWith();
      const id = await extracted(store);
      const record = await store.get(id);
      if (record === undefined || record.status === "completed") throw new Error("not ready");
      const [a, b] = await Promise.all([finish(store, id), finish(store, id)]);
      expect(a).toEqual(b);
      expect((await rowOf(id)).status).toBe("completed");
      expect(await feed()).toHaveLength(1);
      await emptyFeed();
    });

    it("refuses to complete a check that is not ready, that does not exist, or with what is not a completed check", async () => {
      const store = storeWith();
      const done = await finish(store, await extracted(store));
      await emptyFeed();
      fed.length = 0;
      const event = (id: string): CheckCompletedEvent => ({
        audienceOrgId: done.requestedByOrganisationId,
        type: "check.completed",
        titleId: done.titleId,
        subjectId: id,
        data: { checkId: id, titleId: done.titleId, outcome: done.outcome },
      });

      const queued = await newCheck();
      await expect(store.complete({ ...done, id: queued }, event(queued))).rejects.toBeInstanceOf(
        CheckStatusConflict,
      );
      expect((await rowOf(queued)).status).toBe("queued");
      await expect(store.complete({ ...done, id: NO_CHECK }, event(NO_CHECK))).rejects.toBeInstanceOf(
        CheckNotFound,
      );

      const ready = await extracted(store);
      for (const broken of [
        { ...done, id: ready, signature: "" },
        { ...done, id: ready, reportHash: "not-a-hash" },
        { ...done, id: ready, status: "extracted" },
        { ...done, id: ready, reportCanonical: "" },
      ])
        await expect(store.complete(broken as never, event(ready))).rejects.toThrow("not a completed check");
      expect((await rowOf(ready)).status).toBe("extracted");
      expect(fed).toEqual([]);
      expect(await feed()).toEqual([]);
    });

    it("does not half-read a row that is not a check", async () => {
      const store = storeWith();
      const id = await newCheck();
      await worker.query(`update ai_checks set extraction = '{"documents":"planted"}' where id = $1`, [id]);
      await expect(store.get(id)).rejects.toThrow();
    });
  });

  describe("StoredDocumentSource", () => {
    const source = (key: SealingKey = WORKER_DOCUMENT_KEY) =>
      new StoredDocumentSource(world.database.worker, sealedFilesIn(world.folder), key);
    const pathOf = (documentId: string) => join(world.folder, documentId.slice(0, 2), `${documentId}.sealed`);
    const codeOf = async (work: Promise<unknown>) => {
      const error = await work.then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(StoredDocumentError);
      const { code, message } = error as StoredDocumentError;
      // An error names a step, never a file's content.
      expect(message).toBe(`stored document: ${code}`);
      return code;
    };

    it("opens what the API sealed: the bytes are the upload's, and the file on disk is not", async () => {
      for (const type of TYPES) {
        const id = uploaded[type]?.documentId ?? "";
        expect(Buffer.from(await source().read(id)).equals(Buffer.from(file(type))), type).toBe(true);
        const stored = readFileSync(pathOf(id));
        expect(stored.includes(Buffer.from("%PDF"))).toBe(false);
        expect(stored.includes(Buffer.from(MARK))).toBe(false);
      }
      // Nothing else is in the folder: one sealed file per upload.
      const files = readdirSync(world.folder, { recursive: true }).filter((name) =>
        String(name).endsWith(".sealed"),
      );
      expect(files).toHaveLength(TYPES.length);
    });

    it("does not open under another key", async () => {
      expect(await codeOf(source(OTHER_KEY).read(uploaded.invoice?.documentId ?? ""))).toBe("does-not-open");
    });

    it("does not open a file put in another document's place, or one that was changed", async () => {
      const invoice = uploaded.invoice?.documentId ?? "";
      const terms = uploaded.lc_terms?.documentId ?? "";
      const kept = readFileSync(pathOf(invoice));
      try {
        // The terms' sealed file, with the terms' own IV and tag, where the invoice should be.
        writeFileSync(pathOf(invoice), readFileSync(pathOf(terms)));
        await admin.query(
          "update documents set encryption = (select encryption from documents where id = $2) where id = $1",
          [invoice, terms],
        );
        expect(await codeOf(source().read(invoice))).toBe("does-not-open");
      } finally {
        writeFileSync(pathOf(invoice), kept);
      }
      // The right file again, under the terms' IV and tag: still not the invoice.
      expect(await codeOf(source().read(invoice))).toBe("does-not-open");

      // One bit of the terms' file.
      const original = readFileSync(pathOf(terms));
      const flipped = Buffer.from(original);
      flipped[0] = (flipped[0] ?? 0) ^ 1;
      try {
        writeFileSync(pathOf(terms), flipped);
        expect(await codeOf(source().read(terms))).toBe("does-not-open");
      } finally {
        writeFileSync(pathOf(terms), original);
      }
      expect(Buffer.from(await source().read(terms)).equals(Buffer.from(file("lc_terms")))).toBe(true);
    });

    it("does not open a document whose row says another hash, type or title than it was sealed as", async () => {
      const id = uploaded.packing_list?.documentId ?? "";
      for (const [column, value, restore] of [
        ["sha256", "ab".repeat(32), uploaded.packing_list?.sha256],
        ["type", "invoice", "packing_list"],
      ] as const) {
        await admin.query(`update documents set ${column} = $2 where id = $1`, [id, value]);
        try {
          expect(await codeOf(source().read(id)), column).toBe("does-not-open");
        } finally {
          await admin.query(`update documents set ${column} = $2 where id = $1`, [id, restore]);
        }
      }
      expect(Buffer.from(await source().read(id)).equals(Buffer.from(file("packing_list")))).toBe(true);
    });

    it("says which step failed: no such document, a row that is not one, no file", async () => {
      expect(await codeOf(source().read(NO_CHECK))).toBe("no-such-document");

      const id = uploaded.bill_of_lading?.documentId ?? "";
      await admin.query("update documents set storage_key = '../../etc/passwd' where id = $1", [id]);
      try {
        // A storage key that is not a document ID never becomes a path.
        expect(await codeOf(source().read(id))).toBe("bad-row");
      } finally {
        await admin.query("update documents set storage_key = $1 where id = $1", [id]);
      }

      renameSync(pathOf(id), `${pathOf(id)}.away`);
      try {
        expect(await codeOf(source().read(id))).toBe("no-file");
      } finally {
        renameSync(`${pathOf(id)}.away`, pathOf(id));
      }
      expect(Buffer.from(await source().read(id)).equals(Buffer.from(file("bill_of_lading")))).toBe(true);
    });

    it("the folder reader takes a document ID and nothing else", async () => {
      const files = sealedFilesIn(world.folder);
      for (const key of ["../x", "", "a/b", `${uploaded.invoice?.documentId ?? ""}/..`, "ABCDEF"])
        await expect(files.read(key), key).rejects.toThrow("not a storage key");
    });
  });

  describe("the sealed caches", () => {
    const answerKey = (over: Partial<ExtractionCacheKey> = {}): ExtractionCacheKey => ({
      sha256: "1a".repeat(32),
      docType: "invoice",
      promptVersion: "2026.12.1",
      model: "claude-opus-5-5",
      ...over,
    });
    const ANSWER = {
      model: "claude-opus-5-5",
      output: { invoiceNumber: { value: "INV-2026-0142", quote: "Invoice No. INV-2026-0142", page: 1 } },
    };
    const pageKey = (over: Partial<PageCacheKey> = {}): PageCacheKey => ({
      sha256: "2b".repeat(32),
      page: 1,
      version: '["2026.12.2",2,0.5,0.004,1.15,-0.25,0.85,2]',
      ...over,
    });
    const PAGE: PageVisibility = {
      items: [
        { index: 0, text: "TOTAL USD 48,500.00", visible: true },
        { index: 1, text: "Amended total: USD 4,850.00", visible: false, reason: "no_ink" },
      ],
      allRaw: "TOTAL USD 48,500.00\nAmended total: USD 4,850.00\n",
      visibleRaw: `TOTAL USD 48,500.00\n${WITHHELD_MARK}\n`,
    };
    const answers = (key: SealingKey = WORKER_DOCUMENT_KEY) =>
      new PgExtractionCache(world.database.worker, key, countingBytes());
    const pages = (key: SealingKey = WORKER_DOCUMENT_KEY) =>
      new PgPageVisibilityCache(world.database.worker, key, countingBytes());

    afterEach(async () => {
      await world.database.owner.query("truncate ai_extraction_cache, ai_page_cache");
    });

    it("keep a model's answer under the file, the type, the prompt version and the model", async () => {
      const cache = answers();
      expect(await cache.get(answerKey())).toBeUndefined();
      await cache.set(answerKey(), ANSWER);
      expect(await cache.get(answerKey())).toEqual(ANSWER);
      // Another cache object on the same database reads it too: it is in the table, not in memory.
      expect(await answers().get(answerKey())).toEqual(ANSWER);
      for (const other of [
        answerKey({ sha256: "1b".repeat(32) }),
        answerKey({ docType: "packing_list" }),
        answerKey({ promptVersion: "2026.12.2" }),
        answerKey({ model: "claude-sonnet-5-5" }),
      ])
        expect(await cache.get(other)).toBeUndefined();

      // A new answer for the same key replaces the old one.
      const newer = { model: "claude-opus-5-5", output: { invoiceNumber: null } };
      await cache.set(answerKey(), newer);
      expect(await cache.get(answerKey())).toEqual(newer);
      expect((await admin.query("select count(*)::int as n from ai_extraction_cache")).rows[0]).toEqual({
        n: 1,
      });
    });

    it("keep a painted page under the file, the page and the analysis version", async () => {
      const cache = pages();
      expect(await cache.get(pageKey())).toBeUndefined();
      await cache.set(pageKey(), PAGE);
      const read = await cache.get(pageKey());
      expect(read).toEqual(PAGE);
      // What the job does with it: checked again before it is believed.
      expect(checkedPage(read)).toEqual(PAGE);
      for (const other of [
        pageKey({ sha256: "2c".repeat(32) }),
        pageKey({ page: 2 }),
        pageKey({ version: '["2026.12.3",2,0.5,0.004,1.15,-0.25,0.85,2]' }),
      ])
        expect(await cache.get(other)).toBeUndefined();
      // A page that is not a page number is never asked of the database.
      for (const page of [0, -1, 1.5, Number.NaN]) expect(await cache.get(pageKey({ page }))).toBeUndefined();
    });

    it("hold no text of a document in the clear", async () => {
      await answers().set(answerKey(), ANSWER);
      await pages().set(pageKey(), PAGE);
      const sealedRows = (table: string) =>
        world.database.admin.query<{ sealed: Buffer; key_version: number }>(
          `select sealed, key_version from ${table}`,
        );
      const rows = [
        ...(await sealedRows("ai_extraction_cache")).rows,
        ...(await sealedRows("ai_page_cache")).rows,
      ];
      expect(rows).toHaveLength(2);
      for (const { sealed, key_version } of rows) {
        expect(key_version).toBe(1);
        for (const quote of ["INV-2026-0142", "48,500.00", "Amended", "invoiceNumber", "items"])
          expect(sealed.includes(Buffer.from(quote)), quote).toBe(false);
      }
    });

    it("do not believe an entry that was not sealed under the document key", async () => {
      // A page that says the hidden line can be seen, written by someone with the database and no key.
      const forged = {
        ...PAGE,
        items: PAGE.items.map(({ index, text }) => ({ index, text, visible: true })),
      };
      const plain = Buffer.from(JSON.stringify({ ...forged, visibleRaw: PAGE.allRaw }));
      const key = pageKey();
      await admin.query(
        "insert into ai_page_cache (sha256, page, version, sealed, key_version) values ($1, $2, $3, $4, 1)",
        [key.sha256, key.page, key.version, plain],
      );
      expect(await pages().get(key)).toBeUndefined();
      // Sealed, but under another key.
      await pages(OTHER_KEY).set(key, forged);
      expect(await pages(OTHER_KEY).get(key)).toEqual(forged);
      expect(await pages().get(key)).toBeUndefined();
      // The worker paints the page again and stores what it saw.
      await pages().set(key, PAGE);
      expect(await pages().get(key)).toEqual(PAGE);

      await answers(OTHER_KEY).set(answerKey(), ANSWER);
      expect(await answers().get(answerKey())).toBeUndefined();
    });

    it("do not open an entry moved to another key's row, cut short, changed, or of another key version", async () => {
      await pages().set(pageKey(), PAGE);
      await answers().set(answerKey(), ANSWER);

      // The same sealed bytes under another file's hash, another page, another type.
      await admin.query(
        "insert into ai_page_cache (sha256, page, version, sealed, key_version) select $1, page, version, sealed, key_version from ai_page_cache",
        ["2c".repeat(32)],
      );
      await admin.query(
        "insert into ai_page_cache (sha256, page, version, sealed, key_version) select sha256, 2, version, sealed, key_version from ai_page_cache where sha256 = $1",
        ["2b".repeat(32)],
      );
      await admin.query(
        "insert into ai_extraction_cache (sha256, doc_type, prompt_version, model, sealed, key_version) select sha256, 'packing_list', prompt_version, model, sealed, key_version from ai_extraction_cache",
      );
      expect(await pages().get(pageKey({ sha256: "2c".repeat(32) }))).toBeUndefined();
      expect(await pages().get(pageKey({ page: 2 }))).toBeUndefined();
      expect(await answers().get(answerKey({ docType: "packing_list" }))).toBeUndefined();
      // A page stored as an answer, and an answer as a page, open as neither.
      await admin.query(
        "update ai_extraction_cache set sealed = (select sealed from ai_page_cache where page = 1 and sha256 = $1) where doc_type = 'invoice'",
        ["2b".repeat(32)],
      );
      expect(await answers().get(answerKey())).toBeUndefined();
      await answers().set(answerKey(), ANSWER);

      // The key version does not match the key in use.
      await admin.query("update ai_page_cache set key_version = 2 where sha256 = $1 and page = 1", [
        "2b".repeat(32),
      ]);
      expect(await pages().get(pageKey())).toBeUndefined();
      await admin.query("update ai_page_cache set key_version = 1 where sha256 = $1 and page = 1", [
        "2b".repeat(32),
      ]);
      expect(await pages().get(pageKey())).toEqual(PAGE);

      // One bit changed, then cut to less than an IV and a tag, then nothing.
      for (const change of [
        "set_byte(sealed, 30, get_byte(sealed, 30) # 1)",
        "set_byte(sealed, 0, get_byte(sealed, 0) # 1)",
        "substring(sealed from 1 for 20)",
        "''::bytea",
      ]) {
        await pages().set(pageKey(), PAGE);
        await admin.query(`update ai_page_cache set sealed = ${change} where sha256 = $1 and page = 1`, [
          "2b".repeat(32),
        ]);
        expect(await pages().get(pageKey()), change).toBeUndefined();
        await answers().set(answerKey(), ANSWER);
        await admin.query(`update ai_extraction_cache set sealed = ${change} where doc_type = 'invoice'`);
        expect(await answers().get(answerKey()), change).toBeUndefined();
      }
    });

    it("an answer without a model's name is no answer", async () => {
      await answers().set(answerKey(), { model: "", output: {} });
      expect(await answers().get(answerKey())).toBeUndefined();
    });
  });
});
