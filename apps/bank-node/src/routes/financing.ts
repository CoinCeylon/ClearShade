/*
 * Financing requests, the node's checks on them, the officer's decision and the saga that
 * follows (#39). The shapes are the ones the merged console reads (apps/bank-console/src/api/
 * financing.ts). Every answer is written through a schema, so a field that is not listed in it
 * cannot leave the node.
 */
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import type { ConsoleDeps } from "../console/context.js";
import { hashOrNull, iso, isoOfBlockTime } from "../console/context.js";
import { dueDiligence, type Diligence } from "../console/due-diligence.js";
import { inbox, sagaEvents, sagas } from "../db/schema.js";
import { conflict, notFound } from "../http/errors.js";
import { ApprovalRefused, approveLoan } from "../saga/steps/04-approval.js";
import { declineAtPlatform } from "../saga/steps/03-already-financed.js";
import { applyTransition, lockSaga, toSaga } from "../saga/store.js";
import { CONFIRMATIONS_NEEDED, type Saga, type SagaData } from "../saga/types.js";
import { slotToPosixMs } from "@clearshade/cardano/codecs";

export const Id = z.uuid();
const IdParams = z.strictObject({ id: Id });
const Time = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

const REQUEST_STATUSES = ["awaiting_decision", "in_progress", "financed", "declined", "stopped"] as const;
type RequestStatus = (typeof REQUEST_STATUSES)[number];

const FinancingRequest = z.strictObject({
  id: Id,
  receivedAt: Time,
  exporter: z.string().min(1).max(120),
  titleId: Hash.nullable(),
  kind: z.enum(["pledge", "invoice_finance"]),
  status: z.enum(REQUEST_STATUSES),
  sagaId: Id.nullable(),
});

const Check = z.strictObject({
  id: z.enum([
    "title_active",
    "carrier_registered",
    "holder_matches",
    "bill_number_matches",
    "title_found_by_lookup",
    "report_signature",
  ]),
  result: z.enum(["pass", "fail", "unknown"]),
  checkedAt: Time,
  carrierCode: z.string().optional(),
  reportHash: Hash.optional(),
  checkerKey: Hash.optional(),
});
/** One word and a time. Nothing else about a claim leaves the node. */
const RegistryResult = z.strictObject({
  result: z.enum(["free", "already_financed", "unknown"]),
  checkedAt: Time,
});
const DueDiligence = z.strictObject({
  request: FinancingRequest,
  checks: z.array(Check),
  registry: RegistryResult,
});

const Approval = z.strictObject({
  collateral: z.enum(["claim_and_pledge", "claim_only"]),
  /** A decimal as text, so no amount is ever rounded by a floating-point number. */
  amount: z.string().regex(/^[1-9]\d{0,11}(\.\d{2})?$/),
  currency: z.enum(["USD", "EUR", "LKR"]),
  tenorDays: z.number().int().min(1).max(365),
  clientRef: z.string().trim().min(1).max(60),
  terms: z.string().max(2000),
});
const ApprovalResult = z.strictObject({
  sagaId: Id,
  enforceableAfter: Time.nullable(),
  claimExpiresAt: Time,
});
const Decline = z.strictObject({ reason: z.string().trim().min(1).max(500) });

const TX_STATUSES = ["built", "signed", "submitted", "confirmed", "expired", "failed"] as const;
const SagaView = z.strictObject({
  id: Id,
  requestId: Id,
  loanId: Id.nullable(),
  collateral: z.enum(["claim_and_pledge", "claim_only"]),
  state: z.enum(["running", "completed", "refused", "compensated", "needs_attention"]),
  step: z.number().int().min(1).max(11),
  recovered: z.boolean(),
  claimTxHash: Hash.nullable(),
  pledge: z
    .strictObject({
      status: z.enum(TX_STATUSES),
      txHash: Hash.nullable(),
      confirmations: z
        .strictObject({ have: z.number().int().min(0), need: z.number().int().min(1) })
        .optional(),
      validTo: Time.optional(),
    })
    .nullable(),
  releaseTxHash: Hash.nullable(),
  updatedAt: Time,
});
type SagaView = z.infer<typeof SagaView>;

type InboxRow = typeof inbox.$inferSelect;
type SagaRow = typeof sagas.$inferSelect;

/** Where a request stands for the officer, from its saga. */
export function requestStatus(saga: SagaRow | undefined): RequestStatus {
  if (saga === undefined) return "awaiting_decision";
  const data = saga.data as SagaData;
  if (saga.state === "awaiting_approval" || (saga.state === "running" && saga.step < 5))
    return "awaiting_decision";
  if (saga.state === "running") return "in_progress";
  if (saga.state === "completed") return "financed";
  if (saga.state === "refused" && data.refusal?.code === "declined_by_officer") return "declined";
  return "stopped";
}

/** A saga is shown once the officer approved: before that it has no collateral method to show. */
const approved = (saga: SagaRow | undefined): saga is SagaRow =>
  saga !== undefined && (saga.data as SagaData).collateralMethod !== undefined;

function requestView(row: InboxRow, saga: SagaRow | undefined): z.infer<typeof FinancingRequest> {
  return {
    id: row.id,
    receivedAt: row.receivedAt.toISOString(),
    exporter:
      row.exporter ?? (row.source === "loan_system" ? "Own loan system" : "Exporter (name not shared)"),
    titleId: row.titleId,
    kind: row.instrument === "title" ? "pledge" : "invoice_finance",
    status: requestStatus(saga),
    sagaId: approved(saga) ? saga.id : null,
  };
}

/** The saga as the console's stepper reads it. Public facts only. */
export function sagaView(deps: ConsoleDeps, row: SagaRow, requestId: string, recovered: boolean): SagaView {
  const saga: Saga = toSaga(row);
  const { data } = saga;
  const pledged = data.collateralMethod === "claim_and_pledge";
  const signed = data.signed?.at(-1);

  let pledge: SagaView["pledge"] = null;
  if (pledged && (saga.step >= 7 || signed !== undefined)) {
    let validTo: string | undefined;
    try {
      if (signed && deps.saga.cardano)
        validTo = iso(slotToPosixMs(signed.ttlSlot, deps.saga.cardano.slotConfig));
    } catch {
      validTo = undefined;
    }
    const have = Math.min(data.confirmations ?? 0, CONFIRMATIONS_NEEDED);
    const status: (typeof TX_STATUSES)[number] =
      data.pledgeTx !== undefined
        ? "confirmed"
        : saga.state === "compensated" || saga.step === 10
          ? signed === undefined
            ? "failed"
            : "expired"
          : signed === undefined
            ? "built"
            : data.witnessSent
              ? "submitted"
              : "signed";
    pledge = {
      status,
      txHash: signed?.txHash ?? null,
      ...(signed
        ? { confirmations: { have: data.pledgeTx ? CONFIRMATIONS_NEEDED : have, need: CONFIRMATIONS_NEEDED } }
        : {}),
      ...(validTo ? { validTo } : {}),
    };
  }
  return {
    id: saga.id,
    requestId,
    loanId: saga.loanId,
    collateral: data.collateralMethod ?? "claim_only",
    state:
      saga.state === "alert"
        ? "needs_attention"
        : saga.state === "awaiting_approval"
          ? "running"
          : saga.state,
    step: saga.step,
    recovered,
    claimTxHash: hashOrNull(data.claimTx?.txHash),
    pledge,
    releaseTxHash: hashOrNull(data.releaseTx?.txHash),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function financingRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  const { db } = deps.saga;
  const officer = { access: "officer" } as const;
  const approver = { access: "approver" } as const;

  async function find(id: string): Promise<{ row: InboxRow; saga: SagaRow | undefined }> {
    const [row] = await db.select().from(inbox).where(eq(inbox.id, id));
    if (row === undefined) throw notFound("No financing request has this ID.");
    const [saga] = await db.select().from(sagas).where(eq(sagas.financingRequestId, row.requestId));
    return { row, saga };
  }

  /** The report the decision was made on, once there is one; the chains as they are now, before. */
  async function report(row: InboxRow): Promise<Diligence> {
    return (row.diligence as Diligence | null) ?? dueDiligence(deps.saga, row);
  }

  app.get(
    "/inbox",
    {
      config: officer,
      schema: {
        tags: ["Financing"],
        querystring: z.strictObject({ status: z.enum(REQUEST_STATUSES).optional() }),
        response: { 200: z.strictObject({ items: z.array(FinancingRequest), feedReachable: z.boolean() }) },
      },
    },
    async (request, reply) => {
      const rows = await db.select().from(inbox).orderBy(desc(inbox.receivedAt));
      const all = await db.select().from(sagas);
      const byRequest = new Map(all.map((saga) => [saga.financingRequestId, saga]));
      const items = rows
        .map((row) => requestView(row, byRequest.get(row.requestId)))
        .filter((item) => request.query.status === undefined || item.status === request.query.status);
      void reply.header("cache-control", "no-store");
      return { items, feedReachable: deps.feedReachable() };
    },
  );

  app.get(
    "/inbox/:id/due-diligence",
    { config: officer, schema: { tags: ["Financing"], params: IdParams, response: { 200: DueDiligence } } },
    async (request, reply) => {
      const { row, saga } = await find(request.params.id);
      void reply.header("cache-control", "no-store");
      return { request: requestView(row, saga), ...(await report(row)) };
    },
  );

  app.post(
    "/inbox/:id/approve",
    {
      config: { ...approver, idempotent: "required" },
      schema: { tags: ["Financing"], params: IdParams, body: Approval, response: { 200: ApprovalResult } },
    },
    async (request, reply) => {
      const { row, saga } = await find(request.params.id);
      if (saga === undefined || saga.state !== "awaiting_approval" || saga.step !== 4)
        throw conflict(
          saga !== undefined && saga.state === "running" && saga.step < 4
            ? "The node is still checking this request."
            : "This request has already been decided.",
        );

      // The chains as they are at the moment of the decision, not as they were when the page loaded.
      const diligence = await dueDiligence(deps.saga, row);
      if (
        diligence.registry.result === "already_financed" ||
        diligence.checks.some((check) => check.result === "fail")
      )
        throw conflict("The checks no longer pass. Reload the request.");

      const { body } = request;
      let result;
      try {
        result = await approveLoan(
          deps.saga,
          saga.id,
          {
            amount: body.amount,
            currency: body.currency,
            tenorDays: body.tenorDays,
            collateralMethod: body.collateral,
            clientRef: body.clientRef,
            terms: body.terms === "" ? {} : { notes: body.terms },
          },
          request.session?.officer.id ?? "officer",
        );
      } catch (error) {
        if (error instanceof ApprovalRefused) throw conflict(APPROVAL_REFUSALS[error.code]);
        throw error;
      }
      await db.update(inbox).set({ status: "in_progress", diligence }).where(eq(inbox.id, row.id));
      void reply.header("cache-control", "no-store");
      return {
        sagaId: saga.id,
        enforceableAfter: result.enforceableAfter === null ? null : iso(result.enforceableAfter),
        claimExpiresAt: isoOfBlockTime(result.claimExpiresAt),
      };
    },
  );

  app.post(
    "/inbox/:id/decline",
    { config: approver, schema: { tags: ["Financing"], params: IdParams, body: Decline } },
    async (request, reply) => {
      const { row, saga } = await find(request.params.id);
      if (saga === undefined) throw conflict("The node is still checking this request.");
      const diligence = await report(row);
      const declined = await db.transaction(async (tx) => {
        const locked = await lockSaga(tx, saga.id);
        if (locked === null || locked.state !== "awaiting_approval" || locked.step !== 4) return null;
        // The reason stays in the bank's own audit log. The platform is told a code and no words.
        await applyTransition(
          tx,
          deps.saga.audit,
          locked,
          { to: "refuse", code: "declined_by_officer", detail: { reason: request.body.reason } },
          new Date(deps.saga.clock()),
          request.session?.officer.id ?? "officer",
        );
        await tx.update(inbox).set({ status: "declined", diligence }).where(eq(inbox.id, row.id));
        return locked;
      });
      if (declined === null) throw conflict("This request has already been decided.");
      await declineAtPlatform(deps.saga, declined, "declined");
      return reply.code(204).send();
    },
  );

  async function loadSaga(id: string): Promise<SagaView> {
    const [row] = await db.select().from(sagas).where(eq(sagas.id, id));
    if (!approved(row) || row.financingRequestId === null) throw notFound("No saga has this ID.");
    const [request] = await db
      .select({ id: inbox.id })
      .from(inbox)
      .where(eq(inbox.requestId, row.financingRequestId));
    if (request === undefined) throw notFound("No saga has this ID.");
    const events = await db
      .select({ detail: sagaEvents.detail })
      .from(sagaEvents)
      .where(and(eq(sagaEvents.sagaId, id)));
    const recovered = events.some((event) => (event.detail as { recovered?: unknown }).recovered === true);
    return sagaView(deps, row, request.id, recovered);
  }

  app.get(
    "/sagas/:id",
    { config: officer, schema: { tags: ["Financing"], params: IdParams, response: { 200: SagaView } } },
    async (request, reply) => {
      void reply.header("cache-control", "no-store");
      return loadSaga(request.params.id);
    },
  );

  // The same saga as server-sent events: one event now, one after every change, until it is over.
  app.get(
    "/sagas/:id/stream",
    { config: officer, schema: { tags: ["Financing"], params: IdParams } },
    async (request, reply) => {
      let view = await loadSaga(request.params.id);
      // From here the answer is written by hand: Fastify sends nothing more for this request.
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
        "x-request-id": request.id,
      });
      const send = () => raw.write(`event: saga\ndata: ${JSON.stringify(SagaView.parse(view))}\n\n`);
      send();
      let open = true;
      raw.on("close", () => {
        open = false;
      });
      // At most ten minutes: the Pledge's own window. The console asks again after that.
      for (let turn = 0; open && view.state === "running" && turn < 300; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (!open) break;
        const next = await loadSaga(request.params.id);
        if (next.updatedAt !== view.updatedAt) {
          view = next;
          send();
        }
      }
      raw.end();
      return reply;
    },
  );

  done();
}

const APPROVAL_REFUSALS: Record<ApprovalRefused["code"], string> = {
  saga_not_found: "This request has already been decided.",
  not_awaiting_approval: "This request has already been decided.",
  pledge_needs_a_verified_title:
    "There is no verified title to pledge. Lend against the claim alone, or decline.",
  pledge_not_configured: "This node does not pledge titles yet. Lend against the claim alone, or decline.",
  claim_expiry_beyond_cap: "The tenor is too long: the claim would outlast the registry's one-year limit.",
  enforceable_after_beyond_cap:
    "The tenor is too long: the pledge could be enforced only after the claim's one-year limit.",
};
