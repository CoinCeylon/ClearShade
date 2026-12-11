/*
 * A real PostgreSQL for the database tests.
 *
 * The tests need DATABASE_URL to be a SUPERUSER connection to a database whose name ends in
 * `_test`, as the CI service gives (`postgres://postgres:…@localhost:5432/clearshade_test`). Each
 * test file then gets a database of its own, made here and dropped when the file is done, so files
 * can run side by side and nothing is left behind. The database named in DATABASE_URL is only
 * connected to; nothing in it is read or changed.
 *
 * Without a usable database the tests are skipped, with one line on stderr that says why. On CI
 * (the CI variable is set) that is an error instead: there the tests must run.
 *
 * The three roles of infra/postgres/init are made if they are missing (without a password or LOGIN:
 * the tests act as them with SET ROLE from the superuser connection).
 */
import { randomBytes } from "node:crypto";

import pg from "pg";

export const OWNER_ROLE = "clearshade_owner";
export const APP_ROLE = "clearshade_app";
/** The role the check worker runs as (0005_ai_check_storage.sql). */
export const WORKER_ROLE = "clearshade_worker";

export type Usable = { ok: true; url: string };
export type Unusable = { ok: false; reason: string };

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
}

function withDatabase(url: string, name: string): string {
  const next = new URL(url);
  next.pathname = `/${name}`;
  return next.href;
}

async function check(env: Record<string, string | undefined>): Promise<Usable | Unusable> {
  const url = env.DATABASE_URL;
  if (url === undefined || url === "") return { ok: false, reason: "DATABASE_URL is not set" };
  if (!URL.canParse(url)) return { ok: false, reason: "DATABASE_URL is not a URL" };
  // Never work beside a database that could hold real data.
  if (!databaseName(url).endsWith("_test"))
    return { ok: false, reason: "DATABASE_URL does not name a database ending in _test" };

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
  } catch (error) {
    const code = (error as { code?: string }).code ?? "no answer";
    return { ok: false, reason: `no database is reachable at DATABASE_URL (${code})` };
  }
  try {
    const { rows } = await client.query<{ rolsuper: boolean }>(
      "select rolsuper from pg_roles where rolname = current_user",
    );
    if (rows[0]?.rolsuper !== true)
      return {
        ok: false,
        reason: "DATABASE_URL is not a superuser connection (the tests create databases and roles)",
      };
    return { ok: true, url };
  } finally {
    await client.end();
  }
}

/**
 * Whether the database tests can run. Call it once at the top of a test file:
 *
 *   const database = await findTestDatabase();
 *   describe.skipIf(!database.ok)("…", () => { … });
 */
export async function findTestDatabase(
  env: Record<string, string | undefined> = process.env,
  report: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): Promise<Usable | Unusable> {
  const found = await check(env);
  if (found.ok) return found;
  const message = `database tests: ${found.reason}`;
  if (env.CI !== undefined && env.CI !== "" && env.CI !== "false")
    throw new Error(`${message}. On CI the database tests must run.`);
  report(`[@clearshade/api] SKIPPED ${message}. See apps/api/README.md.`);
  return found;
}

export type TestDatabase = {
  name: string;
  /** As the superuser. */
  admin: pg.Pool;
  /** As the role that owns the schema and runs migrations. */
  owner: pg.Pool;
  /** As the role the API runs as. */
  app: pg.Pool;
  /** As the role the check worker runs as. */
  worker: pg.Pool;
  drop(): Promise<void>;
};

/** Makes a fresh, empty database owned by the owner role, with one pool per role. */
export async function createTestDatabase(url: string): Promise<TestDatabase> {
  const name = `${databaseName(url)}_${randomBytes(6).toString("hex")}`;
  const server = new pg.Client({ connectionString: url });
  await server.connect();
  try {
    // Another test file may be making the same roles at this moment.
    for (const role of [OWNER_ROLE, APP_ROLE, WORKER_ROLE])
      await server.query(
        `DO $$ BEGIN CREATE ROLE ${role} NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
      );
    await server.query(`CREATE DATABASE "${name}" OWNER ${OWNER_ROLE}`);
  } finally {
    await server.end();
  }

  const connectionString = withDatabase(url, name);
  const pool = (role?: string) =>
    new pg.Pool({ connectionString, max: 3, ...(role === undefined ? {} : { options: `-c role=${role}` }) });
  const database: TestDatabase = {
    name,
    admin: pool(),
    owner: pool(OWNER_ROLE),
    app: pool(APP_ROLE),
    worker: pool(WORKER_ROLE),
    drop: async () => {
      await Promise.all([
        database.admin.end(),
        database.owner.end(),
        database.app.end(),
        database.worker.end(),
      ]);
      const cleaner = new pg.Client({ connectionString: url });
      await cleaner.connect();
      try {
        await cleaner.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await cleaner.end();
      }
    },
  };
  return database;
}

/** The PostgreSQL error code of a rejected query, or undefined if it did not reject. */
export async function errorCode(query: Promise<unknown>): Promise<string | undefined> {
  try {
    await query;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

/** Every row of every table in `public`, as text: to search for something that must not be stored. */
export async function dumpEverything(pool: pg.Pool): Promise<string> {
  const tables = await pool.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1",
  );
  const parts: string[] = [];
  for (const { table_name } of tables.rows) {
    const rows = await pool.query<{ row: string }>(
      `select row_to_json(t)::text as row from "${table_name}" t`,
    );
    parts.push(...rows.rows.map(({ row }) => `${table_name}: ${row}`));
  }
  return parts.join("\n");
}

/** A fixed source of "random" bytes for tests: byte i of call n is derived from n and i. Never use it elsewhere. */
export function fixedBytes(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from({ length: size }, (_unused, index) => (call * 37 + index * 11 + 1) % 256);
  };
}
