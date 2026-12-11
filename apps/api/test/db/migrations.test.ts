import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as drizzleKit from "drizzle-kit/api";

import { MIGRATIONS_FOLDER, runMigrations } from "../../src/db/migrate.js";
import * as schema from "../../src/db/schema.js";
import { APP_ROLE, createTestDatabase, errorCode, findTestDatabase, type TestDatabase } from "./harness.js";

const found = await findTestDatabase();

/** The two functions of drizzle-kit used here, with the types this test needs of them. */
const kit = drizzleKit as unknown as {
  generateDrizzleJson(tables: Record<string, unknown>, previousId?: string): unknown;
  generateMigration(previous: unknown, current: unknown): Promise<string[]>;
};

/** Every table of the issue, with the columns it names. A table may have more (`id`, `created_at`). */
const EXPECTED: Record<string, string[]> = {
  organisations: ["slug", "name", "kind", "carrier_code", "country", "registry_key_hash"],
  users: ["email", "password_hash", "display_name", "disabled_at", "last_sign_in_at"],
  memberships: ["user_id", "organisation_id", "role"],
  api_keys: [
    "organisation_id",
    "name",
    "prefix",
    "key_hash",
    "role",
    "scopes",
    "last_used_at",
    "expires_at",
    "revoked_at",
    "created_by",
  ],
  sessions: [
    "token_hash",
    "user_id",
    "organisation_id",
    "role",
    "expires_at",
    "last_seen_at",
    "ip",
    "user_agent",
    "revoked_at",
  ],
  custody_keys: [
    "organisation_id",
    "purpose",
    "key_hash",
    "public_key",
    "ciphertext",
    "iv",
    "auth_tag",
    "wrapped_dek",
    "dek_iv",
    "dek_auth_tag",
    "master_key_version",
    "disabled_at",
  ],
  titles: [
    "title_id",
    "carrier_org_id",
    "carrier_key_hash",
    "holder_key_hash",
    "status",
    "utxo_tx_hash",
    "utxo_index",
    "last_tx_hash",
    "block_hash",
    "slot",
    "block_height",
    "datum",
    "bl_number",
    "carrier_code",
    "bl_number_normalised",
    "bl_details",
    "bl_salt",
    "doc_salt",
    "doc_sha256",
  ],
  title_events: [
    "title_id",
    "kind",
    "tx_hash",
    "block_hash",
    "slot",
    "block_height",
    "tx_index",
    "block_time",
    "data",
  ],
  documents: [
    "title_id",
    "organisation_id",
    "type",
    "filename",
    "sha256",
    "size_bytes",
    "storage_key",
    "encryption",
  ],
  ai_checks: [
    "title_id",
    "requested_by",
    "organisation_id",
    "status",
    "extraction",
    "outcome",
    "report_json",
    "report_canonical",
    "report_hash",
    "signature",
    "signer_public_key",
    "ruleset_version",
    "model_id",
    "error",
    "error_type",
    "completed_at",
  ],
  ai_check_documents: ["check_id", "document_id", "type", "sha256"],
  ai_extraction_cache: ["sha256", "doc_type", "prompt_version", "model", "sealed", "key_version"],
  ai_page_cache: ["sha256", "page", "version", "sealed", "key_version"],
  financing_requests: ["title_id", "exporter_org_id", "bank_org_id", "check_id", "status"],
  listings: [
    "title_id",
    "mode",
    "buyer_key_hash",
    "expires_at",
    "price",
    "lender_amount",
    "buyer_bank_key_hash",
    "terms_hash",
    "status",
    "seller_org_id",
    "created_by_user",
    "buyer_org_id",
    "buyer_bank_org_id",
    "lender_org_id",
    "pledged",
    "mode_a_terms",
    "terms_salt",
    "funds_confirmed_at",
    "funds_confirmed_by_user",
    "release_payment_ref",
    "transaction_id",
    "buy_transaction_id",
    "cancel_transaction_id",
    "release_transaction_id",
  ],
  organisation_wallets: ["organisation_id", "key_hash", "address", "linked_by_user", "linked_at"],
  transactions: [
    "purpose",
    "title_id",
    "cbor_unsigned",
    "body_hash",
    "required_signers",
    "witnesses",
    "status",
    "tx_hash",
    "valid_to_slot",
    "submitted_at",
    "confirmed_at",
    "block_hash",
    "error",
    "created_by_org",
    "signers",
    "sponsor_inputs",
    "valid_from_slot",
    "history",
  ],
  surrender_requests: [
    "title_id",
    "requested_by_org",
    "requested_by_user",
    "status",
    "approved_by_user",
    "approved_at",
    "transaction_id",
  ],
  idempotency_keys: [
    "principal",
    "key",
    "method",
    "route",
    "request_hash",
    "state",
    "response_status",
    "response_body",
    "expires_at",
  ],
  custody_intents: [
    "action",
    "organisation_id",
    "custody_key_id",
    "title_id",
    "approved_by_user_id",
    "financing_request_id",
    "requesting_bank_org_id",
    "expected",
    "status",
    "expires_at",
    "consumed_tx_hash",
    "created_at",
  ],
  events: ["id", "audience_org_id", "type", "title_id", "subject_id", "data", "created_at"],
  registry_state: [
    "network",
    "policy_id",
    "utxo_tx_hash",
    "utxo_index",
    "datum",
    "datum_version",
    "block_hash",
    "block_height",
    "slot",
    "undecodable_utxo",
    "created_at",
    "updated_at",
  ],
  audit_log: [
    "id",
    "at",
    "actor_type",
    "actor_id",
    "organisation_id",
    "action",
    "target_type",
    "target_id",
    "request_id",
    "ip",
    "outcome",
    "details",
  ],
  webhook_endpoints: [
    "organisation_id",
    "url",
    "event_types",
    "secret_ciphertext",
    "secret_wrapped_key",
    "previous_ciphertext",
    "previous_wrapped_key",
    "previous_until",
    "active",
  ],
  webhook_outbox: ["event_id", "endpoint_id", "status", "attempts", "next_attempt_at", "last_error"],
};

const EXPECTED_INDEXES = [
  "events_audience_org_id_id_idx",
  "events_title_id_subject_id_idx",
  "titles_holder_key_hash_idx",
  "titles_status_idx",
  "title_events_title_id_slot_idx",
  "transactions_status_idx",
  "financing_requests_bank_org_id_status_idx",
  "idempotency_keys_expires_at_idx",
  "audit_log_at_idx",
  "titles_carrier_code_bl_number_normalised_key",
  "title_events_title_id_tx_hash_kind_key",
  "webhook_endpoints_organisation_id_idx",
  "webhook_outbox_event_endpoint_key",
  "webhook_outbox_due_idx",
];

const H32 = "ab".repeat(32);
const H28 = "cd".repeat(28);

describe.skipIf(!found.ok)("migrations", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    if (!found.ok) return;
    database = await createTestDatabase(found.url);
  });
  afterAll(async () => {
    await database?.drop();
  });

  const columns = async () =>
    (
      await database.admin.query<{ table_name: string; column_name: string; data_type: string }>(
        "select table_name, column_name, data_type from information_schema.columns where table_schema = 'public' order by 1, 2",
      )
    ).rows;
  const applied = async () =>
    Number(
      (await database.admin.query<{ count: string }>("select count(*) from drizzle.__drizzle_migrations"))
        .rows[0]?.count,
    );
  const files = () => readdirSync(MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));

  it("migrations_apply_on_empty_database", async () => {
    expect(await columns()).toEqual([]);
    await runMigrations(database.owner);

    const tables = new Set((await columns()).map((column) => column.table_name));
    expect([...tables].sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(await applied()).toBe(files().length);
    expect(files().length).toBeGreaterThanOrEqual(2);
  });

  it("migrations_are_repeatable", async () => {
    const before = { columns: await columns(), applied: await applied() };
    await runMigrations(database.owner);
    await runMigrations(database.owner);
    expect({ columns: await columns(), applied: await applied() }).toEqual(before);
  });

  it("has every table of the design with its columns", async () => {
    const actual = await columns();
    for (const [table, expected] of Object.entries(EXPECTED)) {
      const present = actual
        .filter((column) => column.table_name === table)
        .map((column) => column.column_name);
      expect(
        expected.filter((name) => !present.includes(name)),
        table,
      ).toEqual([]);
    }
    // Times are timestamptz everywhere; ciphertext is bytea.
    expect(actual.filter((column) => column.data_type === "timestamp without time zone")).toEqual([]);
    const custody = actual.filter((column) => column.table_name === "custody_keys");
    for (const name of ["ciphertext", "iv", "auth_tag", "wrapped_dek", "dek_iv", "dek_auth_tag"])
      expect(custody.find((column) => column.column_name === name)?.data_type, name).toBe("bytea");
    // The two caches of the AI check hold sealed bytes; the signed report is text, beside its jsonb.
    for (const table of ["ai_extraction_cache", "ai_page_cache"])
      expect(
        actual.find((column) => column.table_name === table && column.column_name === "sealed")?.data_type,
        table,
      ).toBe("bytea");
    const check = (name: string) =>
      actual.find((column) => column.table_name === "ai_checks" && column.column_name === name)?.data_type;
    expect(check("report_canonical")).toBe("text");
    expect(check("report_json")).toBe("jsonb");
    expect(check("extraction")).toBe("jsonb");
    // A time that mirrors an on-chain field is POSIX milliseconds.
    expect(
      actual.find((column) => column.table_name === "listings" && column.column_name === "expires_at")
        ?.data_type,
    ).toBe("bigint");
  });

  it("has the indexes for the lookups the design names", async () => {
    const { rows } = await database.admin.query<{ indexname: string }>(
      "select indexname from pg_indexes where schemaname = 'public'",
    );
    const names = rows.map((row) => row.indexname);
    for (const index of EXPECTED_INDEXES) expect(names, index).toContain(index);
  });

  it("financing_requests_has_no_amount_columns", async () => {
    const forbidden = /amount|price|tenor|rate|principal|interest|client/;
    const actual = await columns();
    const financing = actual
      .filter((column) => column.table_name === "financing_requests")
      .map((column) => column.column_name);
    expect(financing.length).toBeGreaterThan(4);
    expect(financing.filter((name) => forbidden.test(name))).toEqual([]);

    // In the whole database, the only columns that can hold an amount are a listing's two, and
    // those take a value only for an atomic swap, whose terms are public on Cardano.
    // (`idempotency_keys.principal` is who sent a request, not the principal of a loan.)
    const anywhere = actual
      .filter((column) => /amount|price|tenor|principal|interest|client|loan/.test(column.column_name))
      .map((column) => `${column.table_name}.${column.column_name}`);
    expect(anywhere.sort()).toEqual([
      "idempotency_keys.principal",
      "listings.lender_amount",
      "listings.price",
    ]);
  });

  describe("constraints", () => {
    let organisationId: string;
    let userId: string;

    beforeAll(async () => {
      if (!found.ok) return;
      const organisation = await database.app.query<{ id: string }>(
        "insert into organisations (slug, name, kind, carrier_code) values ('demo-ocean-line', 'Demo Ocean Line', 'carrier', 'DEMO') returning id",
      );
      organisationId = organisation.rows[0]!.id;
      const user = await database.app.query<{ id: string }>(
        "insert into users (email, password_hash, display_name) values ('clerk@demo.clearshade.test', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'Demo clerk') returning id",
      );
      userId = user.rows[0]!.id;
      await database.app.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $3, 'DEMO 000123', 'DEMO', 'DEMO123', '{}', $1, $1, $1)`,
        [H32, organisationId, H28],
      );
    });

    const insertListing = (values: Record<string, unknown>) => {
      const row = { title_id: H32, buyer_key_hash: H28, expires_at: 1, status: "open", ...values };
      const names = Object.keys(row);
      return database.app.query(
        `insert into listings (${names.join(", ")}) values (${names.map((_name, index) => `$${index + 1}`).join(", ")})`,
        Object.values(row),
      );
    };

    it("listings cannot hold the amounts of a bank-confirmed sale", async () => {
      const modeA = { mode: "bank_confirmed", buyer_bank_key_hash: H28, terms_hash: H32 };
      expect(await errorCode(insertListing(modeA))).toBeUndefined();
      expect(await errorCode(insertListing({ ...modeA, price: 100 }))).toBe("23514");
      expect(await errorCode(insertListing({ ...modeA, lender_amount: 0 }))).toBe("23514");
      expect(await errorCode(insertListing({ ...modeA, terms_hash: null }))).toBe("23514");
      expect(
        await errorCode(database.app.query("update listings set price = 1 where mode = 'bank_confirmed'")),
      ).toBe("23514");

      const modeB = { mode: "atomic_swap", price: 100, lender_amount: 60 };
      expect(await errorCode(insertListing(modeB))).toBeUndefined();
      expect(await errorCode(insertListing({ ...modeB, lender_amount: 101 }))).toBe("23514");
      expect(await errorCode(insertListing({ ...modeB, price: 0, lender_amount: 0 }))).toBe("23514");
      expect(await errorCode(insertListing({ ...modeB, terms_hash: H32 }))).toBe("23514");
      expect(await errorCode(insertListing({ mode: "atomic_swap" }))).toBe("23514");
    });

    it("stores a password only as an argon2id hash, and an email only in lower case", async () => {
      const insert = (email: string, hash: string) =>
        database.app.query("insert into users (email, password_hash, display_name) values ($1, $2, 'x')", [
          email,
          hash,
        ]);
      expect(await errorCode(insert("a@demo.clearshade.test", "plain-text-password"))).toBe("23514");
      expect(await errorCode(insert("b@demo.clearshade.test", "$2b$10$abcdefghijklmnopqrstuv"))).toBe(
        "23514",
      );
      expect(await errorCode(insert("Clerk2@Demo.Clearshade.Test", "$argon2id$v=19$x"))).toBe("23514");
      // The same address again, whatever its case was before it was lowered.
      expect(await errorCode(insert("clerk@demo.clearshade.test", "$argon2id$v=19$x"))).toBe("23505");
    });

    it("stores an API key and a session token only as 64 lower-case hex characters", async () => {
      const key = (hash: string) =>
        database.app.query(
          "insert into api_keys (organisation_id, name, prefix, key_hash, role) values ($1, $2, 'cs_test_abcd', $3, 'bank_node')",
          [organisationId, `key-${hash.length}-${hash.slice(0, 4)}`, hash],
        );
      expect(await errorCode(key(H32))).toBeUndefined();
      expect(await errorCode(key(H32))).toBe("23505");
      expect(await errorCode(key("AB".repeat(32)))).toBe("23514");
      expect(await errorCode(key("ef".repeat(31)))).toBe("23514");
      expect(await errorCode(key("cs_test_not-a-hash"))).toBe("23514");

      const session = (hash: string) =>
        database.app.query(
          "insert into sessions (token_hash, user_id, organisation_id, role, expires_at) values ($1, $2, $3, 'carrier', now() + interval '1 hour')",
          [hash, userId, organisationId],
        );
      expect(await errorCode(session(H32))).toBeUndefined();
      expect(await errorCode(session("the-cookie-value-itself"))).toBe("23514");
    });

    it("allows one title for one bill, and one carrier for one code", async () => {
      const again = database.app.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $3, 'DEMO-000123', 'DEMO', 'DEMO123', '{}', $1, $1, $1)`,
        ["12".repeat(32), organisationId, H28],
      );
      expect(await errorCode(again)).toBe("23505");
      expect(
        await errorCode(
          database.app.query(
            "insert into organisations (slug, name, kind, carrier_code) values ('other-line', 'Other Line', 'carrier', 'DEMO')",
          ),
        ),
      ).toBe("23505");
      expect(
        await errorCode(
          database.app.query(
            "insert into organisations (slug, name, kind, carrier_code) values ('bank-z', 'Bank Z', 'bank', 'BANK')",
          ),
        ),
      ).toBe("23514");
    });

    it("records a title event once, however often the indexer sees it", async () => {
      const event = () =>
        database.app.query("insert into title_events (title_id, kind, tx_hash) values ($1, 'issued', $1)", [
          H32,
        ]);
      expect(await errorCode(event())).toBeUndefined();
      expect(await errorCode(event())).toBe("23505");
    });
  });

  describe("the runtime role", () => {
    it("can read and write rows, and cannot change the schema", async () => {
      expect(
        (await database.app.query<{ current_user: string }>("select current_user")).rows[0]?.current_user,
      ).toBe(APP_ROLE);
      for (const statement of [
        "create table sneaked_in (id int)",
        "alter table users add column note text",
        "drop table sessions",
        "create index sneaked_idx on users (display_name)",
        "truncate users cascade",
        "select * from drizzle.__drizzle_migrations",
      ])
        expect(await errorCode(database.app.query(statement)), statement).toBe("42501");
      expect(await errorCode(database.app.query("select count(*) from organisations"))).toBeUndefined();
      expect(
        await errorCode(database.app.query("update organisations set name = name where slug = 'none'")),
      ).toBeUndefined();
      expect(await errorCode(database.app.query("delete from sessions where false"))).toBeUndefined();
    });

    it("gets the same rights on a table that a later migration adds", async () => {
      await database.owner.query("create table later_table (id bigserial primary key, note text)");
      expect(
        await errorCode(database.app.query("insert into later_table (note) values ('x')")),
      ).toBeUndefined();
      expect(await errorCode(database.app.query("select * from later_table"))).toBeUndefined();
      expect(await errorCode(database.app.query("drop table later_table"))).toBe("42501");
      await database.owner.query("drop table later_table");
    });
  });
});

describe("the migration files", () => {
  it("are up to date with the schema: generating again would add nothing", async () => {
    const snapshots = readdirSync(join(MIGRATIONS_FOLDER, "meta"))
      .filter((name) => name.endsWith("_snapshot.json"))
      .sort();
    const latest = JSON.parse(
      readFileSync(join(MIGRATIONS_FOLDER, "meta", snapshots.at(-1) ?? ""), "utf8"),
    ) as {
      id: string;
    };
    const pending = await kit.generateMigration(latest, kit.generateDrizzleJson(schema, latest.id));
    expect(pending).toEqual([]);
  });

  it("are all listed in the journal, in order, and the audit migration is one of them", () => {
    const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as {
      dialect: string;
      entries: { idx: number; tag: string }[];
    };
    const files = readdirSync(MIGRATIONS_FOLDER)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(journal.dialect).toBe("postgresql");
    expect(journal.entries.map((entry) => `${entry.tag}.sql`)).toEqual(files);
    expect(journal.entries.map((entry) => entry.idx)).toEqual(files.map((_name, index) => index));

    const audit = files.find((name) => name.includes("audit_log_append_only"));
    expect(audit).toBeDefined();
    const sql = readFileSync(join(MIGRATIONS_FOLDER, audit ?? ""), "utf8");
    expect(sql).toContain("BEFORE UPDATE OR DELETE ON audit_log");
    expect(sql).toContain("BEFORE TRUNCATE ON audit_log");
    expect(sql).toContain("REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM clearshade_app");
  });

  it("hold no password, key or connection string", () => {
    for (const name of readdirSync(MIGRATIONS_FOLDER).filter((file) => file.endsWith(".sql"))) {
      const sql = readFileSync(join(MIGRATIONS_FOLDER, name), "utf8");
      expect(sql, name).not.toMatch(/PASSWORD\s+'|postgres(ql)?:\/\/|cs_test_|cs_live_/i);
    }
  });
});
