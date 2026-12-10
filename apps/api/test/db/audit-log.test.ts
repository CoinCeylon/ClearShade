import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createTestDatabase, errorCode, findTestDatabase, type TestDatabase } from "./harness.js";

const found = await findTestDatabase();

const INSERT =
  "insert into audit_log (actor_type, actor_id, action, target_type, target_id, outcome, details) values ('system', 'seed', 'title.issue', 'title', 'demo', 'success', '{\"note\":\"first\"}')";

/** The trigger's own error: "audit_log is append-only". */
const APPEND_ONLY = "23001";
const PERMISSION_DENIED = "42501";

describe.skipIf(!found.ok)("audit_log", () => {
  let database: TestDatabase;

  beforeAll(async () => {
    if (!found.ok) return;
    database = await createTestDatabase(found.url);
    await runMigrations(database.owner);
  });
  afterAll(async () => {
    await database?.drop();
  });

  const rows = async () =>
    (
      await database.admin.query<{ id: string; action: string; details: unknown }>(
        "select id, action, details from audit_log order by id",
      )
    ).rows;

  it("audit_log_rejects_update_delete_truncate", async () => {
    // The runtime role can add a row and read it.
    expect(await errorCode(database.app.query(INSERT))).toBeUndefined();
    expect(await errorCode(database.app.query(INSERT))).toBeUndefined();
    expect(await errorCode(database.app.query("select * from audit_log"))).toBeUndefined();
    const before = await rows();
    expect(before).toHaveLength(2);

    // It has no right to change, remove or empty.
    expect(await errorCode(database.app.query("update audit_log set action = 'edited'"))).toBe(
      PERMISSION_DENIED,
    );
    expect(await errorCode(database.app.query("delete from audit_log"))).toBe(PERMISSION_DENIED);
    expect(await errorCode(database.app.query("truncate audit_log"))).toBe(PERMISSION_DENIED);

    // The owner has the rights, and the trigger still refuses. So it does for a superuser.
    for (const pool of [database.owner, database.admin]) {
      expect(await errorCode(pool.query("update audit_log set action = 'edited'"))).toBe(APPEND_ONLY);
      expect(await errorCode(pool.query("update audit_log set details = '{}' where id = 1"))).toBe(
        APPEND_ONLY,
      );
      expect(await errorCode(pool.query("delete from audit_log"))).toBe(APPEND_ONLY);
      expect(await errorCode(pool.query("delete from audit_log where id = 1"))).toBe(APPEND_ONLY);
      expect(await errorCode(pool.query("truncate audit_log"))).toBe(APPEND_ONLY);
      expect(await errorCode(pool.query("truncate audit_log restart identity cascade"))).toBe(APPEND_ONLY);
    }
    await expect(database.owner.query("delete from audit_log")).rejects.toThrow("audit_log is append-only");

    expect(await rows()).toEqual(before);
    // And adding still works afterwards.
    expect(await errorCode(database.owner.query(INSERT))).toBeUndefined();
    expect(await rows()).toHaveLength(3);
  });

  it("an update that changes nothing is refused too", async () => {
    expect(await errorCode(database.owner.query("update audit_log set action = action"))).toBe(APPEND_ONLY);
  });

  it("gives each row its time and number", async () => {
    const { rows: added } = await database.app.query<{ id: string; at: Date }>(`${INSERT} returning id, at`);
    expect(Number(added[0]?.id)).toBeGreaterThan(0);
    expect(added[0]?.at).toBeInstanceOf(Date);
  });
});
