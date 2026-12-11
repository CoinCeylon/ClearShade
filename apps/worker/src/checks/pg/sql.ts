/**
 * The little the check worker needs of a PostgreSQL connection. A `pg.Pool` is one of these as it is,
 * so the worker's start-up passes its pool; nothing here imports a database driver.
 *
 * The worker connects as its own role, `clearshade_worker`, which may read checks and documents and
 * write extractions, signed reports and the two caches, and nothing else
 * (apps/api/drizzle/0005_ai_check_storage.sql).
 */
export type SqlRows<R> = { rows: R[]; rowCount: number | null };

export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<SqlRows<R>>;
}

export interface SqlPool extends SqlClient {
  connect(): Promise<SqlClient & { release(): void }>;
}

/** Runs `work` in one transaction: all of it is kept, or none. */
export async function inTransaction<T>(pool: SqlPool, work: (tx: SqlClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
}
