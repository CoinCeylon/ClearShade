/*
 * A disposable database for one test file.
 *
 * Tests that need PostgreSQL run when DATABASE_URL names a server they may create databases on
 * (CI's Postgres service; locally, a throwaway container). Each test file makes its own
 * database, owned by its own ordinary role as a bank's database is (infra/postgres/init),
 * applies the migrations as that role, and drops both at the end.
 *
 * Without DATABASE_URL those suites are skipped, and database-required.test.ts fails on CI, so
 * a CI run can never pass with the database tests silently left out.
 */
import pg from "pg";
import { afterAll, beforeAll, describe } from "vitest";

import { createDb, createPool, migrate, type Db } from "../src/db/client.js";

export const ADMIN_URL = process.env.DATABASE_URL;

/** True when a run on CI has no database to test against: the one case that must fail. */
export const missingDatabaseOnCi = (env: Record<string, string | undefined>): boolean =>
  Boolean(env.CI) && !env.DATABASE_URL;

/** `describe` for suites that need the database: skipped, visibly, when there is none. */
export function describeWithDatabase(name: string, suite: () => void): void {
  describe.skipIf(!ADMIN_URL)(name, suite);
}

/** TEST VALUE: the password of the throwaway role, which exists only while one test file runs. */
const TEST_ROLE_PASSWORD = "test-only-role-password";

let made = 0;

export type TestDatabase = {
  url: string;
  /** Connected as the role that owns the database: what a bank node is. */
  pool: pg.Pool;
  db: Db;
  /** Connected to the same database as the server's superuser. */
  superuser: pg.Pool;
  role: string;
  drop(): Promise<void>;
};

export async function createTestDatabase(label: string): Promise<TestDatabase> {
  if (!ADMIN_URL) throw new Error("DATABASE_URL is not set");
  made += 1;
  // Unique per process, per moment and per call; lower-case, as an unquoted name would be.
  const name = `cs_bn_${label}_${process.pid}_${Date.now().toString(36)}_${made}`.toLowerCase();
  if (!/^[a-z0-9_]{1,56}$/.test(name)) throw new Error("the test database label must be short and plain");
  const role = `${name}_owner`;

  const admin = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
  try {
    await admin.query(`create role "${role}" login password '${TEST_ROLE_PASSWORD}'`);
    await admin.query(`create database "${name}" owner "${role}"`);
  } finally {
    await admin.end();
  }

  const ownerUrl = new URL(ADMIN_URL);
  ownerUrl.username = role;
  ownerUrl.password = TEST_ROLE_PASSWORD;
  ownerUrl.pathname = `/${name}`;
  const superUrl = new URL(ADMIN_URL);
  superUrl.pathname = `/${name}`;

  const pool = createPool({ connectionString: ownerUrl.toString() });
  const superuser = new pg.Pool({ connectionString: superUrl.toString(), max: 2 });
  await migrate(pool);

  return {
    url: ownerUrl.toString(),
    pool,
    db: createDb(pool),
    superuser,
    role,
    async drop() {
      await pool.end().catch(() => undefined);
      await superuser.end().catch(() => undefined);
      const cleaner = new pg.Pool({ connectionString: ADMIN_URL, max: 1 });
      try {
        await cleaner.query(`drop database if exists "${name}" with (force)`);
        await cleaner.query(`drop role if exists "${role}"`);
      } finally {
        await cleaner.end();
      }
    },
  };
}

/**
 * A database for the suite this is called in: made before its tests, dropped after them, also
 * when a later hook or a test fails. Returns a getter, for use inside hooks and tests.
 */
export function useTestDatabase(label: string): () => TestDatabase {
  let database: TestDatabase | undefined;
  beforeAll(async () => {
    database = await createTestDatabase(label);
  });
  afterAll(async () => {
    await database?.drop();
  });
  return () => {
    if (database === undefined) throw new Error("the test database is not ready");
    return database;
  };
}
