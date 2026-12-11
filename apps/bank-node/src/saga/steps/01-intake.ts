/*
 * Step 1, intake: where a case starts (DESIGN §7.1 step 1; §7.4).
 *
 * Two doors. The platform's event feed brings an exporter's financing request, with the bill
 * number, its salt and the signed AI report, shared with this bank only. The bank's own loan
 * system brings a case of its own (the loan-booking API of #39 calls `openCase`).
 *
 * A case is keyed by its request ID: an event seen twice opens nothing the second time. The
 * feed's cursor is saved with each event, in the same transaction as the case it opened.
 */
import {
  BlNumber,
  FinancingRequestShared,
  fromHex,
  InvoiceFinancingRequestShared,
  normaliseCarrierCode,
  SharedReport,
} from "@clearshade/shared";
import { z } from "zod";

import type { Tx } from "../../db/client.js";
import { eventCursor, inbox, sagaEvents, sagas } from "../../db/schema.js";
import type { SagaData, SagaDeps } from "../types.js";

/**
 * A financing request against a title, as the event feed carries it (#33, #43). The request and
 * the report are the platform's own schemas (@clearshade/shared): what it sends is what is read.
 */
export const FinancingRequestEvent = z.looseObject({
  id: z.string().min(1),
  type: z.literal("financing_request.received"),
  request: FinancingRequestShared,
  /** The signed AI report: its canonical text and the checker's signature over its hash. */
  /** The exporter's organisation, as the exporter shared it with this bank. */
  exporter: z.string().trim().min(1).max(120).optional(),
  report: SharedReport.optional(),
});

/**
 * A financing request against an invoice (#43): the bill the invoice belongs to, and no title, no
 * salt and no report. The bank treats it as it treats a case of its own loan system: it asks
 * whether a title exists for the bill, and whether the shipment is financed already.
 */
export const InvoiceFinancingRequestEvent = z.looseObject({
  id: z.string().min(1),
  type: z.literal("financing_request.received"),
  request: InvoiceFinancingRequestShared,
});

/** A case from the bank's own loan system: a shipment the bank wants to lend against. */
export const LoanSystemCase = z.strictObject({
  /** The bank's own reference for the case. The same reference opens the same case. */
  reference: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  /** The client, as the bank's own system names it. Stays in the bank. */
  client: z.string().trim().min(1).max(120).optional(),
  carrierCode: z.string().transform((code, context) => {
    try {
      return normaliseCarrierCode(code);
    } catch {
      context.addIssue({ code: "custom", message: "not a carrier code" });
      return z.NEVER;
    }
  }),
  blNumber: BlNumber,
});
export type LoanSystemCase = z.input<typeof LoanSystemCase>;

export type NewCase =
  | { source: "platform"; event: z.infer<typeof FinancingRequestEvent> }
  | { source: "platform"; invoice: z.infer<typeof InvoiceFinancingRequestEvent> }
  | { source: "loan_system"; case: LoanSystemCase };

/** The request ID a loan-system case is keyed by. */
export const loanSystemRequestId = (reference: string) => `loan-system:${reference}`;

/**
 * Opens a case, in the caller's transaction: its inbox row, its saga at step 2, and the saga's
 * first event and audit row. A case that exists is left as it is.
 */
export async function openCase(
  tx: Tx,
  deps: Pick<SagaDeps, "audit" | "clock">,
  input: NewCase,
): Promise<{ sagaId: string; created: boolean }> {
  const now = new Date(deps.clock());
  let requestId: string;
  let data: SagaData;
  let row: typeof inbox.$inferInsert;

  if (input.source === "platform" && "invoice" in input) {
    const { request } = input.invoice;
    requestId = request.id;
    data = { source: "platform", carrierCode: request.carrierCode };
    row = {
      requestId,
      source: "platform",
      instrument: "invoice",
      carrierCode: request.carrierCode,
      blNumber: request.blNumber,
      receivedAt: now,
    };
  } else if (input.source === "platform") {
    const { request, report } = input.event;
    requestId = request.id;
    data = { source: "platform", titleId: request.titleId };
    row = {
      requestId,
      source: "platform",
      titleId: request.titleId,
      instrument: "title",
      blNumber: request.blNumber,
      blSalt: fromHex(request.blSalt),
      // The canonical text, kept as it was sent: it is what was hashed and signed.
      report: report ? { canonical: report.canonical } : null,
      reportHash: fromHex(request.reportHash),
      reportSignature: report ? fromHex(report.signature) : null,
      holderKeyHash: request.holderKeyHash,
      exporter: input.event.exporter ?? null,
      receivedAt: now,
    };
  } else {
    const parsed = LoanSystemCase.parse(input.case);
    requestId = loanSystemRequestId(parsed.reference);
    data = { source: "loan_system", carrierCode: parsed.carrierCode };
    row = {
      requestId,
      source: "loan_system",
      instrument: "bill_of_lading",
      carrierCode: parsed.carrierCode,
      exporter: parsed.client ?? null,
      blNumber: parsed.blNumber,
      receivedAt: now,
    };
  }

  await tx.insert(inbox).values(row).onConflictDoNothing({ target: inbox.requestId });
  const created = await tx
    .insert(sagas)
    .values({
      financingRequestId: requestId,
      step: 2,
      state: "running",
      data,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: sagas.financingRequestId })
    .returning({ id: sagas.id });
  const [saga] = created;
  if (saga === undefined) {
    const existing = await tx.query.sagas.findFirst({
      columns: { id: true },
      where: (table, { eq }) => eq(table.financingRequestId, requestId),
    });
    if (!existing) throw new Error("the case exists and its saga does not");
    return { sagaId: existing.id, created: false };
  }

  await tx.insert(sagaEvents).values({
    sagaId: saga.id,
    step: 2,
    fromState: null,
    toState: "running:2",
    detail: { kind: "opened", source: data.source },
    at: now,
  });
  await deps.audit(
    { actor: "system", action: "saga.opened", subject: saga.id, detail: { source: data.source, step: 2 } },
    tx,
  );
  return { sagaId: saga.id, created: true };
}

/** Reads the event feed from the saved cursor and opens a case for each financing request. */
export async function pollIntake(
  deps: Pick<SagaDeps, "db" | "audit" | "clock" | "platform" | "log" | "onEvent">,
): Promise<number> {
  const saved = await deps.db.select({ cursor: eventCursor.cursor }).from(eventCursor);
  const cursor = saved[0]?.cursor ?? null;
  const { events, nextCursor } = await deps.platform.getEvents(cursor);

  let opened = 0;
  const saveCursor = (tx: Tx, value: string) =>
    tx
      .insert(eventCursor)
      .values({ id: true, cursor: value, updatedAt: new Date(deps.clock()) })
      .onConflictDoUpdate({
        target: eventCursor.id,
        set: { cursor: value, updatedAt: new Date(deps.clock()) },
      });

  for (const event of events) {
    const received = event.type === "financing_request.received";
    // Against an invoice, or against a title: the two forms have no member in common but the ID.
    const invoice = received ? InvoiceFinancingRequestEvent.safeParse(event) : undefined;
    const parsed = received && !invoice?.success ? FinancingRequestEvent.safeParse(event) : undefined;
    await deps.db.transaction(async (tx) => {
      if (invoice?.success) {
        const result = await openCase(tx, deps, { source: "platform", invoice: invoice.data });
        if (result.created) opened += 1;
      } else if (parsed?.success) {
        const result = await openCase(tx, deps, { source: "platform", event: parsed.data });
        if (result.created) opened += 1;
      }
      // The cursor moves with every event, also one this node does not act on: an event that
      // cannot be read must not stop the feed for ever.
      await saveCursor(tx, event.id);
    });
    if (parsed && !parsed.success)
      deps.log.warn({ eventId: event.id }, "a financing request event could not be read");
    if (parsed === undefined) deps.onEvent?.(event.type);
  }
  // The feed's own cursor, when it gives one, is where the next read starts.
  const last = events.at(-1)?.id ?? cursor;
  if (nextCursor !== null && nextCursor !== last)
    await deps.db.transaction((tx) => saveCursor(tx, nextCursor));
  return opened;
}
