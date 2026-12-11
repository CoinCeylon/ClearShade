/*
 * The typed database client: Drizzle over the `pg` pool (pool.ts).
 *
 *   const db = createDb(pool);
 *   const [title] = await db.select().from(titles).where(eq(titles.titleId, id));
 *
 * The API and the worker both use it; the worker imports it as `@clearshade/api/db`.
 */
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";

import * as schema from "./schema.js";

export type Db = NodePgDatabase<typeof schema>;

/** A transaction handle has the same query methods as `Db`. */
export type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createDb(pool: pg.Pool): Db {
  return drizzle(pool, { schema });
}
