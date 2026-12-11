import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { beforeAll, expect, it } from "vitest";

import { createAudit, type AuditEntry } from "../src/audit.js";
import { migrate } from "../src/db/client.js";
import * as schema from "../src/db/schema.js";
import { createScrubber } from "../src/scrubber.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { TEST_SECRETS } from "./helpers.js";

describeWithDatabase("the bank database", () => {
  const testDatabase = useTestDatabase("audit");
  let database: TestDatabase;
  beforeAll(async () => {
    database = testDatabase();
    await database.pool.query(
      "insert into audit_log (actor, action, subject) values ('system', 'test.first', 'row-1'), ('system', 'test.second', 'row-2')",
    );
  });

  const count = async () =>
    Number((await database.superuser.query<{ n: string }>("select count(*) as n from audit_log")).rows[0]?.n);

  it("has every table the bank node keeps, after the migrations", async () => {
    const tables = await database.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "alerts",
      "audit_log",
      "chain_txs",
      "claims",
      "event_cursor",
      "idempotency_keys",
      "inbox",
      "listings",
      "loans",
      "officer_sessions",
      "officers",
      "one_time_keys",
      "reconciliation_runs",
      "saga_events",
      "sagas",
    ]);
  });

  it("has, in every table, exactly the columns the schema file names", async () => {
    const tables = (Object.values(schema) as unknown[]).filter((value): value is PgTable =>
      is(value, PgTable),
    );
    expect(tables).toHaveLength(15);
    for (const table of tables) {
      const { name, columns } = getTableConfig(table);
      const found = await database.pool.query<{ column_name: string }>(
        "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1",
        [name],
      );
      expect(found.rows.map((row) => row.column_name).sort(), name).toEqual(
        columns.map((column) => column.name).sort(),
      );
    }
  });

  it("applies the migrations a second time without changing anything", async () => {
    await expect(migrate(database.pool)).resolves.toBeUndefined();
    expect(await count()).toBe(2);
  });

  it("audit_log_is_append_only: the role that runs the node cannot change, remove or empty it", async () => {
    await expect(database.pool.query("update audit_log set actor = 'someone-else'")).rejects.toMatchObject({
      code: "42501",
    });
    await expect(database.pool.query("delete from audit_log")).rejects.toMatchObject({ code: "42501" });
    await expect(database.pool.query("truncate audit_log")).rejects.toMatchObject({ code: "42501" });

    const rights = await database.superuser.query<{ privilege: string; held: boolean }>(
      `select privilege, has_table_privilege($1, 'audit_log', privilege) as held
         from unnest(array['INSERT', 'SELECT', 'UPDATE', 'DELETE', 'TRUNCATE']) as privilege`,
      [database.role],
    );
    expect(Object.fromEntries(rights.rows.map((row) => [row.privilege, row.held]))).toEqual({
      INSERT: true,
      SELECT: true,
      UPDATE: false,
      DELETE: false,
      TRUNCATE: false,
    });
    expect(await count()).toBe(2);
  });

  it("audit_log_is_append_only: the trigger refuses every role, the superuser included", async () => {
    // A superuser passes every privilege check, so what stops it here is the trigger alone.
    const refused = { code: "23001", message: expect.stringContaining("audit_log is append-only") as string };
    await expect(
      database.superuser.query("update audit_log set actor = 'someone-else'"),
    ).rejects.toMatchObject(refused);
    await expect(
      database.superuser.query("delete from audit_log where action = 'test.first'"),
    ).rejects.toMatchObject(refused);
    await expect(database.superuser.query("truncate audit_log")).rejects.toMatchObject(refused);
    await expect(database.superuser.query("truncate audit_log cascade")).rejects.toMatchObject(refused);

    const rows = await database.superuser.query<{ actor: string; action: string }>(
      "select actor, action from audit_log order by id",
    );
    expect(rows.rows).toEqual([
      { actor: "system", action: "test.first" },
      { actor: "system", action: "test.second" },
    ]);
  });

  it("still takes new rows", async () => {
    const audit = createAudit(database.db, createScrubber());
    await audit({
      actor: "officer-1",
      action: "test.third",
      subject: "row-3",
      detail: { accountIndex: 4, nested: { ok: true } },
      requestId: "req-12345678",
    });
    const row = await database.pool.query<{ detail: unknown; request_id: string; at: Date }>(
      "select detail, request_id, at from audit_log where action = 'test.third'",
    );
    expect(row.rows[0]?.detail).toEqual({ accountIndex: 4, nested: { ok: true } });
    expect(row.rows[0]?.request_id).toBe("req-12345678");
    expect(row.rows[0]?.at).toBeInstanceOf(Date);
  });

  it("refuses an entry with a field named like a secret, at any depth", async () => {
    const audit = createAudit(database.db, createScrubber());
    const before = await count();
    const details: Record<
      string,
      AuditEntry["detail"] extends infer D ? (D extends Record<string, infer V> ? V : never) : never
    >[] = [
      { seed: "x" },
      { claimSecret: "x" },
      { nonce: "x" },
      { deep: { memberSecret: "x" } },
      { list: [{ privateKey: "x" }] },
      { pepper: null },
    ];
    for (const detail of details)
      await expect(audit({ actor: "system", action: "test.bad", detail })).rejects.toThrow(
        "an audit entry may not have a field named",
      );
    expect(await count()).toBe(before);
  });

  it("refuses an entry that holds a secret this node knows, whatever the field is called", async () => {
    const scrubber = createScrubber();
    scrubber.addBytes(Buffer.from(TEST_SECRETS.memberSecret, "hex"));
    const audit = createAudit(database.db, scrubber);
    const before = await count();

    await expect(
      audit({ actor: "system", action: "test.bad", detail: { note: `value ${TEST_SECRETS.memberSecret}` } }),
    ).rejects.toThrow("may not hold secret material");
    await expect(
      audit({ actor: "system", action: "test.bad", subject: TEST_SECRETS.memberSecret }),
    ).rejects.toThrow("may not hold secret material");
    // The refusal does not repeat the value.
    await expect(
      audit({ actor: "system", action: "test.bad", detail: { note: TEST_SECRETS.memberSecret } }),
    ).rejects.not.toThrow(TEST_SECRETS.memberSecret);
    expect(await count()).toBe(before);
  });

  it("keeps a claim's secret and nonce at 32 bytes, and a nonce only with its commitment", async () => {
    const loan = await database.pool.query<{ id: string }>(
      `insert into loans (collateral_method, client_ref, amount, currency, tenor_days, outstanding, status)
       values ('claim_only', 'client-1', 1000.00, 'USD', 90, 1000.00, 'awaiting_approval') returning id`,
    );
    const loanId = loan.rows[0]?.id;
    const insert = (key: Buffer, secret: Buffer, nonce: Buffer | null, commitment: Buffer | null) =>
      database.pool.query(
        `insert into claims (loan_id, key, claim_secret, nonce, claim_commitment, registered_at, expires_at, cap_at, status)
         values ($1, $2, $3, $4, $5, 1, 2, 3, 'pending')`,
        [loanId, key, secret, nonce, commitment],
      );
    const b32 = (fill: number) => Buffer.alloc(32, fill);

    await expect(insert(b32(1), b32(2), null, null)).resolves.toBeDefined();
    await expect(insert(b32(3), b32(4), b32(5), b32(6))).resolves.toBeDefined();
    await expect(insert(Buffer.alloc(31, 7), b32(8), null, null)).rejects.toThrow("claims_sizes");
    await expect(insert(b32(9), Buffer.alloc(16, 1), null, null)).rejects.toThrow("claims_sizes");
    await expect(insert(b32(10), b32(11), b32(12), null)).rejects.toThrow("claims_nonce_with_commitment");
    await expect(insert(b32(13), b32(14), null, b32(15))).rejects.toThrow("claims_nonce_with_commitment");
    // One claim per shipment key.
    await expect(insert(b32(1), b32(16), null, null)).rejects.toMatchObject({ code: "23505" });
  });

  it("keeps the pledge deadline for claim-and-pledge loans only (#65)", async () => {
    const insert = (method: string, enforceableAfter: number | null) =>
      database.pool.query(
        `insert into loans (collateral_method, client_ref, amount, currency, tenor_days, outstanding, status, enforceable_after)
         values ($1, 'client-2', 1000.00, 'USD', 90, 1000.00, 'awaiting_approval', $2)`,
        [method, enforceableAfter],
      );
    await expect(insert("claim_and_pledge", 1_900_000_000_000)).resolves.toBeDefined();
    await expect(insert("claim_only", null)).resolves.toBeDefined();
    await expect(insert("claim_only", 1_900_000_000_000)).rejects.toMatchObject({ code: "23514" });
    await expect(insert("unsecured", null)).rejects.toMatchObject({ code: "22P02" });
  });

  it("stores only argon2id password hashes, and one officer per email whatever its case", async () => {
    const insert = (email: string, hash: string) =>
      database.pool.query("insert into officers (email, name, password_hash) values ($1, 'Officer', $2)", [
        email,
        hash,
      ]);
    await expect(
      insert("a@bank.test", "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA"),
    ).resolves.toBeDefined();
    await expect(insert("b@bank.test", "$2b$12$abcdefghijklmnopqrstuv")).rejects.toThrow(
      "officers_password_hash_argon2id",
    );
    await expect(insert("c@bank.test", "$argon2i$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA")).rejects.toThrow(
      "officers_password_hash_argon2id",
    );
    await expect(insert("d@bank.test", "plain-text")).rejects.toThrow("officers_password_hash_argon2id");
    await expect(insert("A@Bank.Test", "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA")).rejects.toMatchObject(
      {
        code: "23505",
      },
    );
  });
});
