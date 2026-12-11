/*
 * Reconciliation for the console (#40): the alerts, acknowledging one, and a run on demand.
 *
 * The job tells more conditions apart than the console has kinds of alert, so each alert
 * carries both: `kind`, one of the console's (apps/bank-console/src/api/contract/loans.ts), and
 * `type`, the job's own word. Every condition has a kind, so every alert is on the screen.
 */
import { and, desc, eq, isNotNull, ne } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import type { ConsoleDeps } from "../console/context.js";
import { alerts, reconciliationRuns } from "../db/schema.js";
import { conflict, notFound } from "../http/errors.js";
import { ALERT_TYPES, type AlertType } from "../reconcile/decide.js";
import { runReconciliation } from "../reconcile/job.js";
import { Id } from "./financing.js";

const IdParams = z.strictObject({ id: Id });
const Time = z.iso.datetime({ offset: true });

/** The kinds the console shows (apps/bank-console/src/api/loans.ts). */
export const ALERT_KINDS = [
  "loan_without_claim",
  "pledge_missing",
  "pledge_without_claim",
  "claim_without_loan",
  "claim_near_cap",
  "renewal_failed",
  "enforce_available",
] as const;
type AlertKind = (typeof ALERT_KINDS)[number];

/** The console's kind for each of the job's conditions. */
export const KIND_OF: Record<AlertType, AlertKind> = {
  loan_without_claim: "loan_without_claim",
  pledge_missing: "pledge_missing",
  pledge_without_claim: "pledge_without_claim",
  // A pledge on a key of the bank that no loan uses has no claim behind it either.
  unknown_pledge: "pledge_without_claim",
  claim_without_loan: "claim_without_loan",
  cap_approaching: "claim_near_cap",
  cap_reached: "claim_near_cap",
  enforce_available: "enforce_available",
  renewal_failed: "renewal_failed",
};

const Common = {
  id: Id,
  type: z.enum(ALERT_TYPES),
  severity: z.enum(["info", "warning", "critical"]),
  raisedAt: Time,
  lastSeenAt: Time,
  loanId: Id.nullable(),
  claimId: Id.nullable(),
  acknowledgedAt: Time.nullable(),
};
const Alert = z.strictObject({ ...Common, kind: z.enum(ALERT_KINDS) });
const Alerts = z.strictObject({
  items: z.array(Alert),
  /** When the node last compared its loans, claims and pledges. Null before the first run. */
  lastRunAt: Time.nullable(),
});

const Run = z.strictObject({
  startedAt: Time,
  finishedAt: Time,
  ok: z.boolean(),
  renewed: z.number().int(),
  released: z.number().int(),
  repaid: z.number().int(),
  burnt: z.number().int(),
  /** What did not go through, as codes. */
  failed: z.array(z.string()),
  alerts: z.strictObject({ raised: z.number().int(), resolved: z.number().int(), open: z.number().int() }),
});

export function alertRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  const { db } = deps.saga;
  const officer = { access: "officer" } as const;
  const approver = { access: "approver" } as const;

  app.get(
    "/alerts",
    { config: officer, schema: { tags: ["Reconciliation"], response: { 200: Alerts } } },
    async (_request, reply) => {
      const rows = await db
        .select()
        .from(alerts)
        .where(ne(alerts.status, "resolved"))
        .orderBy(desc(alerts.firstSeen));
      const [last] = await db
        .select({ finishedAt: reconciliationRuns.finishedAt })
        .from(reconciliationRuns)
        .where(isNotNull(reconciliationRuns.finishedAt))
        .orderBy(desc(reconciliationRuns.finishedAt))
        .limit(1);

      const items: z.infer<typeof Alert>[] = [];
      for (const row of rows) {
        const type = ALERT_TYPES.find((known) => known === row.type);
        if (type === undefined) continue;
        items.push({
          id: row.id,
          type,
          severity: row.severity as "info" | "warning" | "critical",
          raisedAt: row.firstSeen.toISOString(),
          lastSeenAt: row.lastSeen.toISOString(),
          loanId: row.loanId,
          claimId: row.claimId,
          acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
          kind: KIND_OF[type],
        });
      }
      void reply.header("cache-control", "no-store");
      return { items, lastRunAt: last?.finishedAt?.toISOString() ?? null };
    },
  );

  // An officer has seen it. The alert stays until its condition is gone.
  app.post(
    "/alerts/:id/ack",
    { config: officer, schema: { tags: ["Reconciliation"], params: IdParams } },
    async (request, reply) => {
      const [row] = await db.select().from(alerts).where(eq(alerts.id, request.params.id));
      if (row === undefined || row.status === "resolved") throw notFound();
      if (row.status === "open")
        await db
          .update(alerts)
          .set({
            status: "acknowledged",
            acknowledgedAt: new Date(deps.saga.clock()),
            acknowledgedBy: request.session?.officer.id ?? null,
          })
          .where(and(eq(alerts.id, row.id), eq(alerts.status, "open")));
      return reply.code(204).send();
    },
  );

  // A run now, for an approver who does not want to wait for the timer.
  app.post(
    "/reconcile",
    { config: approver, schema: { tags: ["Reconciliation"], response: { 200: Run } } },
    async (_request, reply) => {
      const result = await runReconciliation({ console: deps, ...deps.reconcile }, "officer");
      if (!result.ran) throw conflict("A reconciliation run is under way. Look again in a moment.");
      const { summary } = result;
      void reply.header("cache-control", "no-store");
      const times = {
        startedAt: result.startedAt.toISOString(),
        finishedAt: result.finishedAt.toISOString(),
      };
      if (!summary.ok)
        return {
          ...times,
          ok: false,
          renewed: 0,
          released: 0,
          repaid: 0,
          burnt: 0,
          failed: [`run:${summary.reason}`],
          alerts: { raised: 0, resolved: 0, open: 0 },
        };
      return {
        ...times,
        ok: true,
        renewed: summary.renewed,
        released: summary.released,
        repaid: summary.repaid,
        burnt: summary.burnt,
        failed: summary.failed,
        alerts: summary.alerts,
      };
    },
  );

  done();
}
