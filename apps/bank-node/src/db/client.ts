/*
 * The bank's PostgreSQL database: the pool, the Drizzle client on it, and the migrations.
 *
 * Each bank has its own database and its own role (bank_a, bank_b, bank_c; infra/postgres/init),
 * and no role can reach another bank's database.
 */
import { fileURLToPath } from "node:url";

import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate as runMigrations } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema>;
/** A transaction on `Db`: what a function takes when it must be part of the caller's transaction. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The part of a pool that /readyz needs, and that a test can fake. */
export type Queryable = { query(text: string): Promise<unknown> };

export type PoolOptions = {
  connectionString: string;
  /** Called when an idle connection fails. Receives the error code only, never the message. */
  onIdleError?: (code: string) => void;
  max?: number;
};

export function createPool(options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    application_name: "clearshade-bank-node",
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // Without a listener, an error on an idle connection (the database restarting) ends the process.
  pool.on("error", (error: Error & { code?: string }) => {
    options.onIdleError?.(error.code ?? error.name);
  });
  return pool;
}

export const createDb = (pool: pg.Pool): Db => drizzle(pool, { schema });

/** The migrations folder: the same path from `src/db` and from `dist/db`. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Applies every migration that has not run yet. Safe to run at every deploy. */
export async function migrate(pool: pg.Pool): Promise<void> {
  await runMigrations(createDb(pool), { migrationsFolder: MIGRATIONS_DIR });
}
