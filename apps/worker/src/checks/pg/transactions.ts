/**
 * One database transaction for the check's report and its event (issue #42).
 *
 * The event feed is written through `appendEvent` of the platform (@clearshade/api/events), which
 * takes a Drizzle transaction; the check store writes its statements as SQL text with values. Both
 * must go through the same transaction, so this is the one place that turns one into the other:
 * the store's text and values are run through the Drizzle transaction's own `execute`.
 *
 * Nothing here imports Drizzle or the platform: the database client and its `sql` helper are passed
 * in, by `start.ts` in the worker and by the tests.
 */
import type { CheckTransaction, RunInTransaction } from "./check-store.js";
import type { SqlRows } from "./sql.js";

/** The little of Drizzle's `sql` helper that is used: a piece of text, a value, and the two joined. */
export interface SqlTagLike {
  raw(text: string): unknown;
  param(value: unknown): unknown;
  join(chunks: unknown[]): unknown;
}

/** The little of a Drizzle transaction that is used. */
export interface DrizzleTransactionLike {
  execute(query: never): PromiseLike<{ rows: unknown[]; rowCount: number | null }>;
}

/** The little of a Drizzle database that is used. */
export interface DrizzleLike<Tx> {
  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}

const PLACEHOLDER = /\$([1-9][0-9]*)/g;

/**
 * SQL text with `$1`, `$2` and its values, as the chunks Drizzle joins: each `$n` becomes the n-th
 * value as a bound parameter, never as text. Throws if the text names a value that was not given.
 */
export function sqlChunks(sql: SqlTagLike, text: string, values: readonly unknown[] = []): unknown[] {
  const chunks: unknown[] = [];
  let from = 0;
  for (const match of text.matchAll(PLACEHOLDER)) {
    const index = Number(match[1]) - 1;
    if (index >= values.length)
      throw new Error(`the statement names $${index + 1} and was given no such value`);
    chunks.push(sql.raw(text.slice(from, match.index)), sql.param(values[index]));
    from = match.index + match[0].length;
  }
  chunks.push(sql.raw(text.slice(from)));
  return chunks;
}

/**
 * Transactions of a Drizzle database, as the check store uses them: `query` runs a statement in the
 * transaction, and `handle` is the Drizzle transaction itself, for `appendEvent`. Whatever `work`
 * throws rolls all of it back.
 */
export function drizzleTransactions<Tx extends DrizzleTransactionLike>(
  db: DrizzleLike<Tx>,
  sql: SqlTagLike,
): RunInTransaction<Tx> {
  return (work) =>
    db.transaction((tx) => {
      const transaction: CheckTransaction<Tx> = {
        handle: tx,
        query: async <R>(text: string, values?: unknown[]): Promise<SqlRows<R>> => {
          const result = await tx.execute(sql.join(sqlChunks(sql, text, values)) as never);
          return { rows: result.rows as R[], rowCount: result.rowCount };
        },
      };
      return work(transaction);
    });
}
