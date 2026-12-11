import { readFileSync } from "node:fs";
import { join } from "node:path";

import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { MIGRATIONS_FOLDER, runMigrations } from "../../src/db/migrate.js";
import { AI_CHECK_STATUSES } from "../../src/db/schema.js";
import {
  APP_ROLE,
  createTestDatabase,
  errorCode,
  findTestDatabase,
  WORKER_ROLE,
  type TestDatabase,
} from "./harness.js";

/*
 * Who may write what in the storage of the AI check (0005_ai_check_storage.sql), asked of a real
 * PostgreSQL as each role: the API, the check worker, the owner and the superuser.
 */
const found = await findTestDatabase();

const NO_RIGHT = "42501";
const CHECK_VIOLATION = "23514";
const IMMUTABLE = "23001"; // restrict_violation, as the trigger raises it

const TITLE = "5e".repeat(32);
const H32 = "ab".repeat(32);
const SIGNATURE = "cd".repeat(64);
const REPORT = '{"outcome":"pass","schema":"clearshade.check/v1"}';

describe.skipIf(!found.ok)("the storage of the AI check", () => {
  let database: TestDatabase;
  let organisationId: string;
  let userId: string;
  let documentId: string;

  beforeAll(async () => {
    if (!found.ok) return;
    database = await createTestDatabase(found.url);
    await runMigrations(database.owner);
    const { admin } = database;
    organisationId = (
      await admin.query<{ id: string }>(
        "insert into organisations (slug, name, kind) values ('demo-tea-exports', 'Demo Tea Exports', 'exporter') returning id",
      )
    ).rows[0]!.id;
    userId = (
      await admin.query<{ id: string }>(
        "insert into users (email, password_hash, display_name) values ('exporter@demo.clearshade.test', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'Demo exporter') returning id",
      )
    ).rows[0]!.id;
    await admin.query(
      `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
       values ($1, $2, $3, $3, 'CS-DOL-000123', 'DEMO', 'CSDOL000123', '{}', $1, $1, $1)`,
      [TITLE, organisationId, "cd".repeat(28)],
    );
    documentId = (
      await admin.query<{ id: string }>(
        `insert into documents (title_id, organisation_id, type, filename, sha256, size_bytes, storage_key, encryption)
         values ($1, $2, 'invoice', 'invoice.pdf', $3, 10, 'k1', '{}') returning id`,
        [TITLE, organisationId, H32],
      )
    ).rows[0]!.id;
  });
  afterAll(async () => {
    await database?.drop();
  });

  /** A new check, made the only way the API's role can make one. */
  const newCheck = async (as: pg.Pool = database.app) =>
    (
      await as.query<{ id: string; status: string }>(
        "insert into ai_checks (title_id, requested_by, organisation_id, created_at) values ($1, $2, $3, now()) returning id, status",
        [TITLE, userId, organisationId],
      )
    ).rows[0]!;

  /** The UPDATE that stores a signed report, as the worker makes it. */
  const complete = (as: pg.Pool, id: string, changes: Record<string, unknown> = {}) => {
    const values: Record<string, unknown> = {
      status: "completed",
      extraction: '{"model":"m","documents":[]}',
      outcome: "pass",
      report_canonical: REPORT,
      report_json: REPORT,
      report_hash: H32,
      signature: SIGNATURE,
      signer_public_key: H32,
      ruleset_version: "2026.12",
      model_id: "claude-opus-5-5",
      completed_at: "2026-12-12T08:00:00.000Z",
      ...changes,
    };
    const names = Object.keys(values);
    return as.query(
      `update ai_checks set ${names.map((name, index) => `${name} = $${index + 2}`).join(", ")} where id = $1`,
      [id, ...Object.values(values)],
    );
  };
  const ready = async () => {
    const { id } = await newCheck();
    await database.worker.query(
      "update ai_checks set status = 'extracted', extraction = '{}' where id = $1",
      [id],
    );
    return id;
  };

  it("has the three roles, and each connection acts as its own", async () => {
    for (const [pool, role] of [
      [database.app, APP_ROLE],
      [database.worker, WORKER_ROLE],
    ] as const)
      expect((await pool.query<{ current_user: string }>("select current_user")).rows[0]?.current_user).toBe(
        role,
      );
    expect(WORKER_ROLE).toBe("clearshade_worker");
  });

  describe("the API's role", () => {
    it("makes a check that is queued, and can make it no other way", async () => {
      const made = await newCheck();
      expect(made.status).toBe("queued");
      const insert = (columns: string, values: string) =>
        database.app.query(
          `insert into ai_checks (title_id, requested_by, organisation_id, ${columns}) values ($1, $2, $3, ${values})`,
          [TITLE, userId, organisationId],
        );
      // Not with a status, an extraction, an outcome or any part of a report of its choosing.
      for (const [columns, values] of [
        ["status", "'completed'"],
        ["status", "'extracted'"],
        ["extraction", "'{}'"],
        ["outcome", "'pass'"],
        ["report_canonical", `'${REPORT}'`],
        ["report_json", "'{}'"],
        ["report_hash", `'${H32}'`],
        ["signature", `'${SIGNATURE}'`],
        ["signer_public_key", `'${H32}'`],
        ["ruleset_version", "'2026.12'"],
        ["model_id", "'m'"],
        ["completed_at", "now()"],
        ["error", "'x'"],
        ["id", "gen_random_uuid()"],
      ] as const)
        expect(await errorCode(insert(columns, values)), columns).toBe(NO_RIGHT);
    });

    it("cannot write an extraction or any part of a report on a check that exists", async () => {
      const { id } = await newCheck();
      for (const assignment of [
        "extraction = '{}'",
        "outcome = 'pass'",
        `report_canonical = '${REPORT}'`,
        "report_json = '{}'",
        `report_hash = '${H32}'`,
        `signature = '${SIGNATURE}'`,
        `signer_public_key = '${H32}'`,
        "ruleset_version = '2026.12'",
        "model_id = 'm'",
        "completed_at = now()",
        "title_id = title_id",
        "organisation_id = organisation_id",
        "requested_by = requested_by",
      ])
        expect(
          await errorCode(database.app.query(`update ai_checks set ${assignment} where id = $1`, [id])),
          assignment,
        ).toBe(NO_RIGHT);
      expect(await errorCode(complete(database.app, id))).toBe(NO_RIGHT);
    });

    it("may mark a check failed, and cannot call one completed", async () => {
      const { id } = await newCheck();
      expect(
        await errorCode(
          database.app.query(
            "update ai_checks set status = 'failed', error_type = 'not-queued' where id = $1",
            [id],
          ),
        ),
      ).toBeUndefined();
      // `completed` needs a report, and the API cannot write one.
      expect(
        await errorCode(database.app.query("update ai_checks set status = 'completed' where id = $1", [id])),
      ).toBe(CHECK_VIOLATION);
    });

    it("cannot delete a check, and can read one", async () => {
      const { id } = await newCheck();
      expect(await errorCode(database.app.query("delete from ai_checks where id = $1", [id]))).toBe(NO_RIGHT);
      expect(await errorCode(database.app.query("truncate ai_checks cascade"))).toBe(NO_RIGHT);
      expect((await database.app.query("select status from ai_checks where id = $1", [id])).rowCount).toBe(1);
    });

    it("lists the documents of a check once, and cannot change or remove the list", async () => {
      const { id } = await newCheck();
      const add = () =>
        database.app.query(
          "insert into ai_check_documents (check_id, document_id, type, sha256) values ($1, $2, 'invoice', $3)",
          [id, documentId, H32],
        );
      expect(await errorCode(add())).toBeUndefined();
      // One document of each type in a check.
      expect(await errorCode(add())).toBe("23505");
      expect(
        await errorCode(
          database.app.query("update ai_check_documents set sha256 = $2 where check_id = $1", [
            id,
            "ef".repeat(32),
          ]),
        ),
      ).toBe(NO_RIGHT);
      expect(
        await errorCode(database.app.query("delete from ai_check_documents where check_id = $1", [id])),
      ).toBe(NO_RIGHT);
    });

    it.each(["ai_page_cache", "ai_extraction_cache"])("has no right at all on %s", async (table) => {
      const page = table === "ai_page_cache";
      const insert = page
        ? `insert into ${table} (sha256, page, version, sealed, key_version) values ('${H32}', 1, 'v', '\\x00', 1)`
        : `insert into ${table} (sha256, doc_type, prompt_version, model, sealed, key_version) values ('${H32}', 'invoice', 'p', 'm', '\\x00', 1)`;
      for (const statement of [
        insert,
        `select * from ${table}`,
        `select count(*) from ${table}`,
        `update ${table} set sealed = '\\x01'`,
        `delete from ${table}`,
        `truncate ${table}`,
      ])
        expect(await errorCode(database.app.query(statement)), statement).toBe(NO_RIGHT);
    });
  });

  describe("the check worker's role", () => {
    it("stores an extraction and a signed report on a check the API made", async () => {
      const { id } = await newCheck();
      const worker = database.worker;
      expect(
        await errorCode(worker.query("update ai_checks set status = 'extracting' where id = $1", [id])),
      ).toBeUndefined();
      expect(
        await errorCode(
          worker.query("update ai_checks set status = 'needs_review', extraction = '{}' where id = $1", [id]),
        ),
      ).toBeUndefined();
      expect(await errorCode(complete(worker, id))).toBeUndefined();
      const { rows } = await worker.query<{ status: string; report_canonical: string }>(
        "select status, report_canonical from ai_checks where id = $1",
        [id],
      );
      // The signed text comes back byte for byte.
      expect(rows[0]).toEqual({ status: "completed", report_canonical: REPORT });
    });

    it("cannot make a check, move it to another title or organisation, or delete it", async () => {
      expect(await errorCode(newCheck(database.worker))).toBe(NO_RIGHT);
      const { id } = await newCheck();
      for (const assignment of [
        "title_id = title_id",
        "organisation_id = organisation_id",
        "requested_by = requested_by",
        "created_at = now()",
        "id = gen_random_uuid()",
        "error = 'a message that could quote a document'",
      ])
        expect(
          await errorCode(database.worker.query(`update ai_checks set ${assignment} where id = $1`, [id])),
          assignment,
        ).toBe(NO_RIGHT);
      expect(await errorCode(database.worker.query("delete from ai_checks where id = $1", [id]))).toBe(
        NO_RIGHT,
      );
    });

    it("reads the documents of a check and cannot change them, or the documents themselves", async () => {
      const worker = database.worker;
      expect(await errorCode(worker.query("select * from ai_check_documents"))).toBeUndefined();
      expect(await errorCode(worker.query("select * from documents"))).toBeUndefined();
      for (const statement of [
        `insert into ai_check_documents (check_id, document_id, type, sha256) values (gen_random_uuid(), '${documentId}', 'invoice', '${H32}')`,
        "update ai_check_documents set sha256 = sha256",
        "delete from ai_check_documents",
        "update documents set sha256 = sha256",
        "delete from documents",
        `insert into documents (title_id, organisation_id, type, filename, sha256, size_bytes, storage_key, encryption) values ('${TITLE}', '${organisationId}', 'invoice', 'x', '${H32}', 1, 'k2', '{}')`,
      ])
        expect(await errorCode(worker.query(statement)), statement).toBe(NO_RIGHT);
    });

    it("keeps the two caches: it may add, read and replace an entry, and never delete one", async () => {
      const worker = database.worker;
      for (const [table, columns, values, conflict] of [
        [
          "ai_page_cache",
          "sha256, page, version, sealed, key_version",
          `'${H32}', 1, 'v', '\\x0102', 1`,
          "sha256, page, version",
        ],
        [
          "ai_extraction_cache",
          "sha256, doc_type, prompt_version, model, sealed, key_version",
          `'${H32}', 'invoice', 'p', 'm', '\\x0102', 1`,
          "sha256, doc_type, prompt_version, model",
        ],
      ] as const) {
        const upsert = `insert into ${table} (${columns}) values (${values}) on conflict (${conflict}) do update set sealed = excluded.sealed`;
        expect(await errorCode(worker.query(upsert)), table).toBeUndefined();
        expect(await errorCode(worker.query(upsert)), table).toBeUndefined();
        expect((await worker.query(`select sealed from ${table}`)).rowCount, table).toBe(1);
        expect(await errorCode(worker.query(`delete from ${table}`)), table).toBe(NO_RIGHT);
        expect(await errorCode(worker.query(`truncate ${table}`)), table).toBe(NO_RIGHT);
      }
    });

    it("has no right on what is not its business: people, sessions, keys, titles, the audit log", async () => {
      for (const table of [
        "users",
        "sessions",
        "api_keys",
        "custody_keys",
        "custody_intents",
        "titles",
        "organisations",
        "memberships",
        "financing_requests",
        "transactions",
        "idempotency_keys",
        "audit_log",
      ])
        expect(await errorCode(database.worker.query(`select * from ${table}`)), table).toBe(NO_RIGHT);
      for (const statement of [
        "create table sneaked_in (id int)",
        "alter table ai_checks add column note text",
        "drop table ai_page_cache",
      ])
        expect(await errorCode(database.worker.query(statement)), statement).toBe(NO_RIGHT);
    });

    it("reads of a title what R11 needs, column by column, and nothing else (0006)", async () => {
      const ok = async (statement: string) =>
        expect(await errorCode(database.worker.query(statement)), statement).toBeUndefined();
      const refused = async (statement: string) =>
        expect(await errorCode(database.worker.query(statement)), statement).toBe(NO_RIGHT);

      await ok("select title_id, status, datum, bl_details, doc_salt from titles");
      await ok(`select datum, doc_salt from titles where title_id = '${TITLE}'`);
      // The bill number and its salt stay with the carrier, the holder and the bank the holder
      // chooses. The check's worker reads untrusted documents and is refused each of them.
      await refused("select bl_salt from titles");
      await refused("select bl_number from titles");
      await refused("select bl_number_normalised from titles");
      await refused("select title_id from titles where position(bl_salt in 'x') > 0");
      await refused("select title_id from titles where bl_number_normalised = 'CSDOL000123'");
      await refused("select count(*) from titles group by bl_salt");
      await refused("select * from titles");
      for (const column of [
        "holder_key_hash",
        "carrier_key_hash",
        "carrier_org_id",
        "utxo_tx_hash",
        "last_tx_hash",
        "doc_sha256",
        "carrier_code",
      ])
        await refused(`select ${column} from titles`);
      for (const statement of [
        "update titles set status = 'active'",
        "update titles set datum = '{}'",
        "update titles set doc_salt = doc_salt",
        "delete from titles",
        `insert into titles (title_id) values ('${TITLE}')`,
      ])
        await refused(statement);

      // Nothing of an organisation: not its name, not its kind.
      for (const statement of [
        "select name from organisations",
        "select kind from organisations",
        "select id from organisations",
        "select 1 from organisations",
        "update organisations set name = 'x'",
      ])
        await refused(statement);
    });

    it("appends to the event feed and can do nothing else with it (0006)", async () => {
      const event = `insert into events (audience_org_id, type, title_id, subject_id, data)
                     values ('${organisationId}', 'check.completed', '${TITLE}', 'x', '{}')`;
      const added = await database.worker.query<{ id: string }>(`${event} returning id`);
      expect(added.rows).toHaveLength(1);
      for (const statement of [
        "select * from events",
        "select data from events",
        "select type, audience_org_id from events",
        `${event} returning data`,
        "update events set data = '{}'",
        "delete from events",
        "truncate events",
        "select setval('events_id_seq', 1)",
      ])
        expect(await errorCode(database.worker.query(statement)), statement).toBe(NO_RIGHT);
      await database.admin.query("delete from events");
    });

    it("0006 gives the API's role nothing: it still cannot write a report, an extraction or a cache", async () => {
      const sql = readFileSync(
        join(MIGRATIONS_FOLDER, "0006_check_worker_title_facts_and_events.sql"),
        "utf8",
      );
      const statements = sql
        .split("\n")
        .filter((line) => !line.startsWith("--"))
        .join("\n");
      expect(statements).not.toContain("clearshade_app");
      expect(statements).not.toMatch(/\b(CREATE|ALTER|DROP|REVOKE|UPDATE|DELETE)\b/);
      expect([...statements.matchAll(/TO (\w+);/g)].map((match) => match[1])).toEqual(
        Array.from({ length: 4 }, () => "clearshade_worker"),
      );
      // The grants, each in full: what the worker's role has beyond 0005 is exactly this.
      expect(statements.split("\n").filter((line) => line.startsWith("GRANT"))).toEqual([
        "GRANT SELECT (title_id, status, datum, bl_details, doc_salt) ON titles TO clearshade_worker;",
        "GRANT INSERT ON events TO clearshade_worker;",
        "GRANT SELECT (id) ON events TO clearshade_worker;",
        "GRANT USAGE ON SEQUENCE events_id_seq TO clearshade_worker;",
      ]);
      for (const kept of ["bl_salt", "bl_number", "organisations"]) expect(statements).not.toContain(kept);
      const { id } = await newCheck();
      for (const statement of [
        `update ai_checks set extraction = '{}' where id = '${id}'`,
        `update ai_checks set report_canonical = '{}', signature = '${SIGNATURE}' where id = '${id}'`,
        "select 1 from ai_page_cache",
        "insert into ai_page_cache (sha256, page, version, sealed, key_version) values ('x', 1, 'v', ''::bytea, 1)",
        "insert into ai_extraction_cache (sha256, doc_type, prompt_version, model, sealed, key_version) values ('x', 'invoice', 'v', 'm', ''::bytea, 1)",
      ])
        expect(await errorCode(database.app.query(statement)), statement).toBe(NO_RIGHT);
    });
  });

  describe("a signed report", () => {
    it("is immutable: no role can change a completed check, the owner and the superuser included", async () => {
      const id = await ready();
      await complete(database.worker, id);
      const before = (
        await database.admin.query<Record<string, unknown>>("select * from ai_checks where id = $1", [id])
      ).rows[0];
      for (const [name, pool] of [
        ["worker", database.worker],
        ["owner", database.owner],
        ["superuser", database.admin],
      ] as const) {
        for (const assignment of [
          "report_canonical = '{}'",
          `report_hash = '${"00".repeat(32)}'`,
          `signature = '${"00".repeat(64)}'`,
          `signer_public_key = '${"00".repeat(32)}'`,
          "outcome = 'fail'",
          "extraction = '{}'",
          "status = 'failed'",
          "model_id = 'another'",
          "ruleset_version = '0'",
          "report_json = '{}'",
          "completed_at = now()",
          // Even a change that changes nothing.
          "status = status",
        ])
          expect(
            await errorCode(pool.query(`update ai_checks set ${assignment} where id = $1`, [id])),
            `${name}: ${assignment}`,
          ).toBe(IMMUTABLE);
        // Signing it again is a change like any other.
        expect(await errorCode(complete(pool, id)), name).toBe(IMMUTABLE);
      }
      // The API's role does not get as far as the trigger for a report column, and is stopped by it for the rest.
      expect(
        await errorCode(
          database.app.query("update ai_checks set status = 'failed', error_type = 'x' where id = $1", [id]),
        ),
      ).toBe(IMMUTABLE);
      expect((await database.admin.query("select * from ai_checks where id = $1", [id])).rows[0]).toEqual(
        before,
      );
    });

    it("is whole or absent: a check is completed exactly when every part of its report is there", async () => {
      for (const missing of [
        "report_canonical",
        "report_json",
        "report_hash",
        "signature",
        "signer_public_key",
        "outcome",
        "ruleset_version",
        "model_id",
        "completed_at",
        "extraction",
      ]) {
        const id = await ready();
        expect(await errorCode(complete(database.worker, id, { [missing]: null })), missing).toBe(
          CHECK_VIOLATION,
        );
      }
      const id = await ready();
      // A report on a check that is not called completed.
      expect(await errorCode(complete(database.worker, id, { status: "needs_review" }))).toBe(
        CHECK_VIOLATION,
      );
      // Hashes and signature in their own form only.
      expect(await errorCode(complete(database.worker, id, { report_hash: "AB".repeat(32) }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await errorCode(complete(database.worker, id, { signature: H32 }))).toBe(CHECK_VIOLATION);
      expect(await errorCode(complete(database.worker, id, { signer_public_key: "xyz" }))).toBe(
        CHECK_VIOLATION,
      );
      expect(await errorCode(complete(database.worker, id))).toBeUndefined();
    });

    it("goes when its title goes, which only the owner can do", async () => {
      const other = "6f".repeat(32);
      await database.admin.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $3, 'CS-DOL-000777', 'DEMO', 'CSDOL000777', '{}', $1, $1, $1)`,
        [other, organisationId, "cd".repeat(28)],
      );
      const { id } = (
        await database.app.query<{ id: string }>(
          "insert into ai_checks (title_id, requested_by, organisation_id) values ($1, $2, $3) returning id",
          [other, userId, organisationId],
        )
      ).rows[0]!;
      await database.worker.query(
        "update ai_checks set status = 'extracted', extraction = '{}' where id = $1",
        [id],
      );
      await complete(database.worker, id);
      expect(await errorCode(database.worker.query("delete from ai_checks where id = $1", [id]))).toBe(
        NO_RIGHT,
      );
      expect(
        await errorCode(database.owner.query("delete from titles where title_id = $1", [other])),
      ).toBeUndefined();
      expect((await database.admin.query("select 1 from ai_checks where id = $1", [id])).rowCount).toBe(0);
    });
  });

  describe("a check's status and error type", () => {
    it("is one of the six statuses", async () => {
      expect([...AI_CHECK_STATUSES]).toEqual([
        "queued",
        "extracting",
        "extracted",
        "needs_review",
        "failed",
        "completed",
      ]);
      const { id } = await newCheck();
      for (const status of ["approved", "pass", "", "QUEUED", "done"])
        expect(
          await errorCode(
            database.worker.query("update ai_checks set status = $2 where id = $1", [id, status]),
          ),
          status,
        ).toBe(CHECK_VIOLATION);
      for (const status of ["extracting", "extracted", "needs_review", "failed", "queued"])
        expect(
          await errorCode(
            database.worker.query("update ai_checks set status = $2 where id = $1", [id, status]),
          ),
          status,
        ).toBeUndefined();
    });

    it("has an error type that is a short code, never a sentence", async () => {
      const { id } = await newCheck();
      const set = (type: string) =>
        errorCode(database.worker.query("update ai_checks set error_type = $2 where id = $1", [id, type]));
      for (const type of [
        "document-hash-mismatch",
        "overloaded_error",
        "unexpected-error-TypeError",
        "a",
        "x".repeat(80),
      ])
        expect(await set(type), type).toBeUndefined();
      for (const type of [
        "",
        "the file says: TOTAL USD 10.00",
        "-leading",
        "x".repeat(81),
        "two\nlines",
        "naïve",
      ])
        expect(await set(type), type).toBe(CHECK_VIOLATION);
    });
  });

  describe("the caches", () => {
    it("take a hash, a page from 1 and a key version from 1", async () => {
      const page = (values: string) =>
        errorCode(
          database.worker.query(
            `insert into ai_page_cache (sha256, page, version, sealed, key_version) values (${values})`,
          ),
        );
      expect(await page(`'${"12".repeat(32)}', 0, 'v', '\\x00', 1`)).toBe(CHECK_VIOLATION);
      expect(await page(`'${"12".repeat(32)}', 1, 'v', '\\x00', 0`)).toBe(CHECK_VIOLATION);
      expect(await page(`'not-a-hash', 1, 'v', '\\x00', 1`)).toBe(CHECK_VIOLATION);
      expect(await page(`'${"12".repeat(32)}', 1, 'v', '\\x00', 1`)).toBeUndefined();
    });
  });

  describe("the migration file", () => {
    const sql = readFileSync(join(MIGRATIONS_FOLDER, "0005_ai_check_storage.sql"), "utf8");

    it("says what each role may do, and refuses to run without the worker's role", () => {
      for (const text of [
        "clearshade_owner",
        "clearshade_app",
        "clearshade_worker",
        "the role clearshade_worker does not exist",
        "REVOKE ALL ON ai_checks, ai_check_documents, ai_extraction_cache, ai_page_cache FROM clearshade_app",
        "BEFORE UPDATE ON ai_checks",
        "a signed check report is immutable",
      ])
        expect(sql).toContain(text);
      // The API is given nothing on the caches after the revoke.
      const afterRevoke = sql.slice(sql.indexOf("REVOKE ALL ON ai_checks"));
      expect(afterRevoke).not.toMatch(/GRANT[^;]*(ai_page_cache|ai_extraction_cache)[^;]*TO clearshade_app/);
    });

    it("does not run on a database that has no role for the worker", async () => {
      if (!found.ok) return;
      // In a database of its own: the role cannot be dropped while others use it, so it is hidden instead.
      const other = await createTestDatabase(found.url);
      try {
        const guard = sql.slice(sql.indexOf("DO $$"), sql.indexOf("END $$;") + "END $$;".length);
        expect(guard).toContain("pg_roles");
        // The same statement, asked about a role that does not exist.
        const code = await errorCode(
          other.owner.query(guard.replaceAll("clearshade_worker", "clearshade_nobody")),
        );
        expect(code).toBe("P0001");
        expect(await errorCode(other.owner.query(guard))).toBeUndefined();
      } finally {
        await other.drop();
      }
    });
  });
});
