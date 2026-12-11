/*
 * Writing the event feed (issue #33, DESIGN §8.1 "Events"). `appendEvent` is the only way a row
 * gets into `events`; the API, the worker's indexer and the AI check all call it.
 *
 *   await db.transaction(async (tx) => {
 *     // … the change the event reports, in the same transaction …
 *     await appendEvent(tx, { audienceOrgId, type: "check.completed", titleId, subjectId: checkId, data: { checkId } });
 *   });
 *
 * Two things happen here and nowhere else.
 *
 * Order. The first statement takes `pg_advisory_xact_lock(hashtext('events'))`, held until the
 * caller's transaction ends. Writers therefore commit one after another, in ID order, and a reader
 * that has seen row N never finds a smaller ID appear later. It must be called inside a
 * transaction: outside one the lock would be gone before the row is committed.
 *
 * Privacy (DESIGN §4.3, threat T17). An event carries IDs and public fields. A row is refused when
 * its data holds
 *   - a key that names an amount, a price, a rate, a tenor, a salt, a bill number or a lender;
 *   - a value that is, or contains, the salt of any title, or the bill number of the event's title;
 *   - the name of a bank organisation.
 * One event is the exception, because it is the consented hand-over itself (DESIGN §8.2,
 * `POST /v1/financing-requests`): `financing_request.received` carries the bill number, its salt
 * and the signed report. It is accepted only when its audience is the bank that the financing
 * request it carries was addressed to; for any other organisation it is refused.
 *
 * Closed events. An event in `CLOSED_FORMS` has data with no free text at all: every member is an
 * ID or one of a few fixed words, and each is checked against the rows it names, so the data can
 * say only what those rows already say. Such an event is not searched for salts and bill numbers:
 * there is nowhere in it to put one. That matters for who may write it: the search has to read
 * every title's salts, and the AI check's worker, which handles untrusted documents, has no right
 * to read them (0006). `check.completed` is the one closed event.
 */
import { FinancingRequestShared, InvoiceFinancingRequestShared } from "@clearshade/shared";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { DbTransaction } from "../db/client.js";
import { aiChecks, events, financingRequests, organisations, titles } from "../db/schema.js";
import { enqueueWebhookDeliveries } from "../webhooks/outbox.js";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type EventData = { [key: string]: JsonValue };

export type NewEvent = {
  /** The one organisation that will see the event. */
  audienceOrgId: string;
  /** `title.pledged`, `check.completed`: lower-case words joined by dots. */
  type: string;
  titleId?: string | null;
  /** What the event is about besides the title: a transaction hash, a check ID. At most 128 characters. */
  subjectId?: string | null;
  data?: EventData;
};

/** Why an event was refused. The message names the rule, never the value that broke it. */
export class EventRefused extends Error {
  override name = "EventRefused";
  constructor(
    readonly code:
      | "not-in-transaction"
      | "bad-type"
      | "bad-data"
      | "forbidden-field"
      | "carries-salt"
      | "carries-bill-number"
      | "carries-bank-name"
      | "wrong-recipient",
    message: string,
  ) {
    super(message);
  }
}

export const FINANCING_REQUEST_RECEIVED = "financing_request.received";

/** What `financing_request.received` carries: what the chosen bank's node reads (issues #30, #42). */
export const FinancingRequestReceivedData = z.strictObject({
  request: FinancingRequestShared,
  /** The AI check's report as its canonical text, and the checker's signature over it. */
  report: z.strictObject({ canonical: z.string().min(1), signature: z.string().min(1) }),
});
export type FinancingRequestReceivedData = z.infer<typeof FinancingRequestReceivedData>;

/** The same event for a request against an invoice (#43): the bill, the invoice's file, and no salt. */
export const FinancingRequestReceivedInvoiceData = z.strictObject({ request: InvoiceFinancingRequestShared });
export type FinancingRequestReceivedInvoiceData = z.infer<typeof FinancingRequestReceivedInvoiceData>;

export const CHECK_COMPLETED = "check.completed";

/** What `check.completed` carries: the check, its title and the outcome. Nothing of the report. */
export const CheckCompletedData = z.strictObject({
  checkId: z.uuid(),
  titleId: z.string().regex(/^[0-9a-f]{64}$/),
  outcome: z.enum(["pass", "fail", "needs_review"]),
});
export type CheckCompletedData = z.infer<typeof CheckCompletedData>;

/**
 * `check.completed` says what one row of `ai_checks` says, and goes to the organisation that ran
 * the check: the check exists and is completed, it is a check of the event's title, its outcome is
 * the one given, and the audience is its organisation. Reads `ai_checks` and nothing else.
 */
async function assertCheckCompleted(tx: DbTransaction, event: NewEvent, data: EventData): Promise<void> {
  const parsed = CheckCompletedData.safeParse(data);
  if (
    !parsed.success ||
    event.titleId !== parsed.data.titleId ||
    (event.subjectId !== undefined && event.subjectId !== null && event.subjectId !== parsed.data.checkId)
  )
    throw new EventRefused("bad-data", `${CHECK_COMPLETED} carries its fixed fields and nothing else`);
  const [check] = await tx
    .select({
      organisationId: aiChecks.organisationId,
      titleId: aiChecks.titleId,
      status: aiChecks.status,
      outcome: aiChecks.outcome,
    })
    .from(aiChecks)
    .where(eq(aiChecks.id, parsed.data.checkId));
  // One answer for "no such check", "another title's check" and "another organisation's check".
  if (
    check === undefined ||
    check.titleId !== parsed.data.titleId ||
    check.organisationId !== event.audienceOrgId ||
    check.status !== "completed" ||
    check.outcome !== parsed.data.outcome
  )
    throw new EventRefused(
      "wrong-recipient",
      `${CHECK_COMPLETED} reports a completed check, with its outcome, to the organisation that ran it`,
    );
}

/**
 * Events whose data is closed (see the note at the top of this file): each has a rule of its own,
 * which checks the data against the rows it names, and is not searched for salts and bill numbers.
 * A new entry must have no free text, and its rule must leave the data nothing to say of its own.
 */
const CLOSED_FORMS: Record<string, (tx: DbTransaction, event: NewEvent, data: EventData) => Promise<void>> = {
  [CHECK_COMPLETED]: assertCheckCompleted,
};

const TYPE = /^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/;
const MAX_DEPTH = 6;
const MAX_BYTES = 16 * 1024;
/** The signed report is longer than any other payload. */
const MAX_BYTES_WITH_REPORT = 512 * 1024;

/** Words that a key of an event's data may not contain: each names something an event never carries. */
const FORBIDDEN_WORDS = new Set([
  "salt",
  "amount",
  "price",
  "rate",
  "tenor",
  "principal",
  "lender",
  "client",
  "password",
  "secret",
]);
const FORBIDDEN_PAIRS = [
  ["bl", "number"],
  ["bill", "number"],
  ["bank", "name"],
];

/** `lenderAmount`, `lender_amount` and `LENDER-AMOUNT` are all the words "lender" and "amount". */
function wordsOf(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

function forbiddenKey(key: string): boolean {
  const words = wordsOf(key);
  if (words.some((word) => FORBIDDEN_WORDS.has(word))) return true;
  return FORBIDDEN_PAIRS.some(([first, second]) =>
    words.some((word, index) => word === first && words[index + 1] === second),
  );
}

/** Every key and every string in the data, however deep. Refuses anything that is not plain JSON. */
function walk(value: unknown, depth: number, keys: string[], strings: string[]): void {
  if (depth > MAX_DEPTH) throw new EventRefused("bad-data", "an event's data is nested too deeply");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    // PostgreSQL stores no NUL in text or jsonb.
    if (value.includes("\u0000")) throw new EventRefused("bad-data", "an event's data holds a NUL character");
    strings.push(value);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new EventRefused("bad-data", "an event's data holds a number JSON cannot write");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, depth + 1, keys, strings);
    return;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      walk(item, depth + 1, keys, strings);
    }
    return;
  }
  throw new EventRefused("bad-data", "an event's data must be plain JSON: text, numbers, lists and objects");
}

const normalise = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** The rules for every event but the consented hand-over. Throws `EventRefused`. */
async function assertPublic(tx: DbTransaction, event: NewEvent, data: EventData): Promise<void> {
  const keys: string[] = [];
  const strings: string[] = [];
  walk(data, 0, keys, strings);
  if (keys.some(forbiddenKey))
    throw new EventRefused(
      "forbidden-field",
      "an event's data has a field that names an amount, a salt, a bill number or a lender",
    );
  if (strings.length === 0) return;

  // A salt is 32 bytes in hexadecimal. No title's salt may appear, under whatever name, in whatever
  // text: the database looks for each title's salts inside the event's text. (Every title is read;
  // an index on the salts would be a list of them, and the table is small.)
  const text = strings.join("\n").toLowerCase();
  if (/[0-9a-f]{64}/.test(text)) {
    const found = await tx
      .select({ titleId: titles.titleId })
      .from(titles)
      .where(sql`position(${titles.blSalt} in ${text}) > 0 OR position(${titles.docSalt} in ${text}) > 0`)
      .limit(1);
    if (found.length > 0) throw new EventRefused("carries-salt", "an event's data holds a title's salt");
  }

  const joined = normalise(text);
  if (event.titleId !== undefined && event.titleId !== null) {
    const [title] = await tx
      .select({ blNumber: titles.blNumber, blNumberNormalised: titles.blNumberNormalised })
      .from(titles)
      .where(eq(titles.titleId, event.titleId));
    if (title !== undefined)
      for (const number of [title.blNumber, title.blNumberNormalised]) {
        const wanted = normalise(number);
        if (wanted !== "" && joined.includes(wanted))
          throw new EventRefused("carries-bill-number", "an event's data holds the title's bill number");
      }
  }

  const banks = await tx
    .select({ name: organisations.name })
    .from(organisations)
    .where(eq(organisations.kind, "bank"));
  for (const { name } of banks) {
    const wanted = normalise(name);
    if (wanted !== "" && joined.includes(wanted))
      throw new EventRefused("carries-bank-name", "an event's data holds the name of a bank");
  }
}

/**
 * The hand-over of a financing request: to the bank it was addressed to, and to no one else. A
 * request against a title carries the request and its signed report; a request against an invoice
 * (#43) carries the bill the invoice belongs to, as the request's own row has it, and no salt.
 */
async function assertHandOver(tx: DbTransaction, event: NewEvent, data: EventData): Promise<void> {
  const wrongRecipient = () =>
    new EventRefused(
      "wrong-recipient",
      "a financing request goes to the bank it was addressed to, and to no other organisation",
    );
  const invoice = FinancingRequestReceivedInvoiceData.safeParse(data);
  if (invoice.success) {
    const { request } = invoice.data;
    const [row] = await tx
      .select({
        bankOrgId: financingRequests.bankOrgId,
        instrument: financingRequests.instrument,
        carrierCode: financingRequests.carrierCode,
        blNumber: financingRequests.blNumber,
        invoiceDocumentId: financingRequests.invoiceDocumentId,
      })
      .from(financingRequests)
      .where(eq(financingRequests.id, request.id));
    // The bill it names is the one the exporter gave for this request, and no other.
    if (
      row === undefined ||
      row.bankOrgId !== event.audienceOrgId ||
      row.instrument !== "invoice" ||
      row.carrierCode !== request.carrierCode ||
      row.blNumber !== request.blNumber ||
      row.invoiceDocumentId !== request.invoice.documentId ||
      (event.titleId !== undefined && event.titleId !== null)
    )
      throw wrongRecipient();
    return;
  }
  const parsed = FinancingRequestReceivedData.safeParse(data);
  if (!parsed.success)
    throw new EventRefused(
      "bad-data",
      `${FINANCING_REQUEST_RECEIVED} carries a request and its signed report, in the shared form`,
    );
  const { request } = parsed.data;
  const [row] = await tx
    .select({ bankOrgId: financingRequests.bankOrgId, titleId: financingRequests.titleId })
    .from(financingRequests)
    .where(eq(financingRequests.id, request.id));
  // One answer for "no such request" and "another bank's request": the caller learns nothing from the difference.
  if (
    row === undefined ||
    row.bankOrgId !== event.audienceOrgId ||
    row.titleId !== request.titleId ||
    (event.titleId !== undefined && event.titleId !== null && event.titleId !== request.titleId)
  )
    throw wrongRecipient();
}

/** Whether the handle is a transaction. A plain connection would drop the lock before the row is committed. */
const inTransaction = (tx: unknown): boolean =>
  typeof tx === "object" && tx !== null && typeof (tx as { rollback?: unknown }).rollback === "function";

/**
 * Appends events to the feed, in the order given, inside the caller's transaction. Returns their IDs.
 * Throws `EventRefused`, and writes nothing, if any one of them breaks a rule above.
 */
export async function appendEvents(tx: DbTransaction, list: readonly NewEvent[]): Promise<bigint[]> {
  if (!inTransaction(tx))
    throw new EventRefused("not-in-transaction", "appendEvent must be called inside a database transaction");
  if (list.length === 0) return [];

  const rows: (typeof events.$inferInsert)[] = [];
  for (const event of list) {
    if (!TYPE.test(event.type) || event.type.length > 80)
      throw new EventRefused("bad-type", "an event type is lower-case words joined by dots");
    const data = event.data ?? {};
    const handOver = event.type === FINANCING_REQUEST_RECEIVED;
    let size: number;
    try {
      size = Buffer.byteLength(JSON.stringify(data));
    } catch {
      throw new EventRefused("bad-data", "an event's data must be plain JSON");
    }
    if (size > (handOver ? MAX_BYTES_WITH_REPORT : MAX_BYTES))
      throw new EventRefused("bad-data", "an event's data is too large");
    const closed = CLOSED_FORMS[event.type];
    if (closed !== undefined) await closed(tx, event, data);
    else if (handOver) await assertHandOver(tx, event, data);
    else await assertPublic(tx, event, data);
    rows.push({
      audienceOrgId: event.audienceOrgId,
      type: event.type,
      titleId: event.titleId ?? null,
      subjectId: event.subjectId ?? null,
      data,
    });
  }

  // Writers queue here until the transaction before them has ended: IDs are committed in order.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('events'))`);
  const ids: bigint[] = [];
  // One statement per row: a multi-row insert does not promise the order of its IDs.
  for (const row of rows) {
    const [inserted] = await tx.insert(events).values(row).returning({ id: events.id });
    if (inserted !== undefined) ids.push(inserted.id);
  }
  await enqueueWebhookDeliveries(
    tx,
    rows.flatMap((row, index) => {
      const id = ids[index];
      return id === undefined ? [] : [{ id, audienceOrgId: row.audienceOrgId, type: row.type }];
    }),
  );
  return ids;
}

/** Appends one event to the feed. See `appendEvents`. */
export async function appendEvent(tx: DbTransaction, event: NewEvent): Promise<bigint> {
  const [id] = await appendEvents(tx, [event]);
  if (id === undefined) throw new Error("the event was not written");
  return id;
}
