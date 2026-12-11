/** `@clearshade/api/db`: the schema, the typed client and the pool, for the API and the worker. */
export * from "./schema.js";
export { createDb, type Db, type DbTransaction } from "./client.js";
export { createPool, type AppPool, type PoolOptions, type Queryable } from "./pool.js";
export { MIGRATIONS_FOLDER, runMigrations } from "./migrate.js";
export { installJobQueue, JOB_QUEUE_SCHEMA, RUNTIME_QUEUE_OPTIONS } from "./job-queue.js";
/*
 * The query operators, for the worker: it builds its queries with the API's copy of drizzle-orm.
 * A copy of its own would be another package to the type checker (pnpm gives each set of peer
 * dependencies its own folder), and its conditions would not fit these tables.
 */
export { and, eq, inArray, isNull, sql } from "drizzle-orm";
/** Marks a financing request pledged once the Pledge built for it is confirmed (#43). */
export { markRequestPledged } from "../financing/status.js";
/** Sends due webhook deliveries. The worker calls this; the feed still works with none (#58). */
export { deliverDueWebhooks } from "../webhooks/deliver.js";
