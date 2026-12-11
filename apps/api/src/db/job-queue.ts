/*
 * The job queue's own tables (pg-boss 12.41.0), installed by the role that runs migrations.
 *
 * pg-boss keeps its tables in a schema of its own, `pgboss`, and makes that schema the first time
 * it starts. The runtime role (`clearshade_app`) may not create a schema, so it never does: the
 * owner installs it here, as the last step of `db:migrate`, and the API and the worker start
 * pg-boss with `migrate: false`, which makes it check the schema and refuse to start without it.
 *
 * What was read in the installed package and shown by a run against PostgreSQL 16 (see
 * test/checks/job-queue.test.ts):
 *   - the installer is pg-boss's own `start()` with `migrate` on: it installs the schema where
 *     there is none and brings an older one up to this release's version;
 *   - with `migrate: false` a role needs USAGE on the schema, SELECT, INSERT, UPDATE and DELETE on
 *     its tables and USAGE on its sequences, and nothing else, to create a queue (a row, no
 *     DDL: these queues are not partitioned), send a job, work it, retry it and run pg-boss's
 *     periodic clean-up;
 *   - rebuilding indexes (`reindex`) needs the owner, so the runtime instances turn it off.
 */
import { PgBoss } from "pg-boss";
import type pg from "pg";

/** The schema pg-boss keeps its tables in. */
export const JOB_QUEUE_SCHEMA = "pgboss";
/** The role the API and the worker run as. */
export const RUNTIME_ROLE = "clearshade_app";

/** What every runtime instance of pg-boss is started with: it checks the schema and never changes it. */
export const RUNTIME_QUEUE_OPTIONS = Object.freeze({
  schema: JOB_QUEUE_SCHEMA,
  migrate: false,
  reindex: false,
} as const);

/**
 * Installs pg-boss's schema, or brings it up to date, and gives the runtime role the use of it.
 * Run as the owner role. Does nothing the second time.
 */
export async function installJobQueue(pool: pg.Pool): Promise<void> {
  const boss = new PgBoss({
    // pg-boss's statements go through the given pool, so they run as the role it connects as.
    // The schema is installed with one text of many statements, which PostgreSQL takes only
    // without parameters: an empty list of values is left out.
    db: {
      executeSql: (text, values) =>
        values === undefined || values.length === 0 ? pool.query(text) : pool.query(text, values),
    },
    schema: JOB_QUEUE_SCHEMA,
    migrate: true,
    // Installing only: no clean-up timers, no schedules, no row in the list of running instances.
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  let failure: unknown;
  boss.on("error", (error: unknown) => {
    failure ??= error;
  });
  try {
    await boss.start();
  } finally {
    await boss.stop({ graceful: false, close: false });
  }
  if (failure !== undefined)
    throw failure instanceof Error ? failure : new Error("pg-boss reported an error");

  await pool.query(`
    GRANT USAGE ON SCHEMA ${JOB_QUEUE_SCHEMA} TO ${RUNTIME_ROLE};
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${JOB_QUEUE_SCHEMA} TO ${RUNTIME_ROLE};
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${JOB_QUEUE_SCHEMA} TO ${RUNTIME_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${JOB_QUEUE_SCHEMA} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${RUNTIME_ROLE};
    ALTER DEFAULT PRIVILEGES IN SCHEMA ${JOB_QUEUE_SCHEMA} GRANT USAGE ON SEQUENCES TO ${RUNTIME_ROLE};
  `);
}
