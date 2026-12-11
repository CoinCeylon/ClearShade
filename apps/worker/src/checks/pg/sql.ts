/**
 * The little the check worker needs of a PostgreSQL connection. A `pg.Pool` is one of these as it is,
 * so the worker's start-up passes its pool; nothing here imports a database driver.
 *
 * The check connects as its own role, `clearshade_worker`, which may read checks, documents and what
 * the check needs of a title, write extractions, signed reports and the two caches, and append an
 * event, and nothing else (apps/api/drizzle/0005_ai_check_storage.sql and 0006).
 */
export type SqlRows<R> = { rows: R[]; rowCount: number | null };

export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<SqlRows<R>>;
}
