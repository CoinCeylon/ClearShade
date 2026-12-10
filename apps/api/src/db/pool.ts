/*
 * The PostgreSQL connection pool. /readyz uses it now; the database client (#14) is built on it.
 *
 * It connects as the runtime role in DATABASE_URL (`clearshade_app`), which can read and write
 * rows but cannot change the schema. Migrations use a separate owner connection.
 */
import pg from "pg";

/** The part of a pool that /readyz needs, and that a test can fake. */
export type Queryable = { query(text: string): Promise<unknown> };

/** What `buildApp` needs of a pool: queries, and an end when the server closes. */
export type AppPool = Queryable & { end(): Promise<void> };

export type PoolOptions = {
  connectionString: string;
  /** Called when an idle connection fails. Receives the error code only, never the message. */
  onIdleError?: (code: string) => void;
};

export function createPool(options: PoolOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    application_name: "clearshade-api",
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  // Without a listener, an error on an idle connection (the database restarting) ends the process.
  pool.on("error", (error: Error & { code?: string }) => {
    options.onIdleError?.(error.code ?? error.name);
  });
  return pool;
}
