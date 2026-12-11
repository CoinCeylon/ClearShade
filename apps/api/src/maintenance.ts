/*
 * Housekeeping that the running server does: at start-up and every hour it removes idempotency
 * keys older than 24 hours and sessions that ended more than a day ago.
 *
 * At start-up it also removes idempotency keys still marked "in progress". There is one API
 * instance, so such a key belongs to a request that died with the previous process; left in place
 * it would answer 409 to every retry for a day. With more than one instance this must change.
 */
import type { FastifyInstance } from "fastify";

import { deleteExpiredIdempotencyKeys } from "./auth/idempotency.js";
import { deleteEndedSessions } from "./auth/sessions.js";
import type { Db } from "./db/client.js";

export const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

export async function runMaintenance(
  db: Db,
  now: Date,
  options: { atStartUp?: boolean } = {},
): Promise<void> {
  await deleteExpiredIdempotencyKeys(db, now, { abandoned: options.atStartUp === true });
  await deleteEndedSessions(db, now);
}

/** Runs the housekeeping now and hourly until the app closes. A failed run is logged and tried again next hour. */
export function startMaintenance(app: FastifyInstance): void {
  const run = (atStartUp: boolean) => {
    runMaintenance(app.deps.db, app.now(), { atStartUp }).catch((error: unknown) => {
      app.log.error({ err: error }, "housekeeping failed");
    });
  };
  run(true);
  const timer = setInterval(() => run(false), MAINTENANCE_INTERVAL_MS);
  timer.unref();
  app.addHook("onClose", (_instance, done) => {
    clearInterval(timer);
    done();
  });
}
