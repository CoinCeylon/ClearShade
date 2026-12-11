/*
 * Applies the SQL migrations in apps/api/drizzle, in order, each one once.
 *
 *   pnpm --filter @clearshade/api db:migrate
 *
 * Migrations run as the OWNER role (DATABASE_MIGRATION_URL, `clearshade_owner`). The API itself
 * connects as the runtime role, which cannot change the schema, and never runs them.
 *
 * The command then installs the job queue's own schema (pg-boss, job-queue.ts), which the runtime
 * role cannot do either.
 */
import { fileURLToPath } from "node:url";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

import { databaseErrorCode, isMain, requireDatabaseUrl, ScriptConfigError } from "./cli.js";
import { installJobQueue } from "./job-queue.js";

/** apps/api/drizzle, from src/db and from dist/db alike. */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** Brings the database the pool points at up to date. Does nothing if it already is. */
export async function runMigrations(pool: pg.Pool): Promise<void> {
  await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_FOLDER });
}

async function main(): Promise<void> {
  const pool = new pg.Pool({
    connectionString: requireDatabaseUrl("DATABASE_MIGRATION_URL"),
    application_name: "clearshade-migrate",
    max: 1,
  });
  try {
    await runMigrations(pool);
    process.stdout.write("Migrations are up to date.\n");
    await installJobQueue(pool);
    process.stdout.write("The job queue's schema is installed.\n");
  } finally {
    await pool.end();
  }
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    // Migrations are the SQL files in this repository, so the failed statement is safe to show.
    const message =
      error instanceof ScriptConfigError
        ? error.message
        : `Migration failed (${databaseErrorCode(error) ?? "no code"}): ${
            error instanceof Error ? (error.message.split("\n")[0] ?? "") : "unknown error"
          }`;
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
