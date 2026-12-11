/*
 * The core-banking stub (issue #44; DESIGN §7.1 step 11, §9): a bank's own system, as far as the
 * demo needs one. A bank node tells it to pay a loan out and that a loan was repaid, and it keeps
 * the bank's own records of both.
 *
 *   POST /core/disbursements   { loanId, amountMinor, currency, clientRef, valueDate }
 *   POST /core/repayments      { loanId, amountMinor, currency, source }
 *   GET  /core/ledger          the booked entries
 *
 * One process per bank. What it holds is that bank's own: amounts and client references that the
 * platform never sees. It never calls the platform, or anything else: it has no client of any kind.
 *
 * Every route needs `Authorization: Bearer <BANK_CORE_TOKEN>`, compared in constant time. A notice
 * is booked once for each loan: the same notice again gets the first booking back, and a different
 * notice for the same loan is refused. One line is logged per booking: the kind, the core
 * reference and the loan's ID. Never the client reference, and never the amount.
 */
import { createHash, timingSafeEqual } from "node:crypto";

import {
  CoreBooking,
  CoreDisbursementRequest,
  CoreLedger,
  CoreRepaymentRequest,
  type CoreLedgerEntry,
} from "@clearshade/shared";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { z } from "zod";

export type BankCoreOptions = {
  /** Which bank's records these are: `bank-a`. */
  bank: string;
  /** The token this bank's node sends. Never logged, never in an answer. */
  token: string;
  /** Where the one line per booking goes. Left out: nowhere. */
  log?: (line: string) => void;
  now?: () => Date;
  /** Entries booked before this start, and where to keep new ones. Left out: memory only. */
  store?: LedgerStore;
};

/** Where the ledger is kept between runs. The stub works without one. */
export type LedgerStore = {
  load(): CoreLedgerEntry[];
  save(entries: readonly CoreLedgerEntry[]): void;
};

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/**
 * Whether the header is `Bearer <token>`, in constant time: both sides are hashed first, so the
 * comparison takes the same time whatever the header's length and wherever it first differs.
 */
export function tokenMatches(header: string | undefined, token: string): boolean {
  const given = digest(header ?? "");
  const wanted = digest(`Bearer ${token}`);
  return timingSafeEqual(given, wanted) && token.length > 0;
}

type Kind = CoreLedgerEntry["type"];
const PREFIX: Record<Kind, string> = { disbursement: "DISB", repayment: "REPAY" };

/**
 * What makes two notices for one loan the same notice: the money and whose it is. Not the value
 * date: a node that sends its notice again after midnight means the same disbursement.
 */
const sameNotice = (a: CoreLedgerEntry, b: Omit<CoreLedgerEntry, "coreRef" | "bookedAt">) =>
  a.amountMinor === b.amountMinor &&
  a.currency === b.currency &&
  a.clientRef === b.clientRef &&
  a.source === b.source;

export function buildBankCore(options: BankCoreOptions): FastifyInstance {
  const now = options.now ?? (() => new Date());
  const entries: CoreLedgerEntry[] = [...(options.store?.load() ?? [])];
  const bankCode = options.bank.toUpperCase().replace(/[^A-Z0-9]/g, "");

  // No request log: a body holds an amount and a client reference.
  const app = Fastify({ logger: false, bodyLimit: 16 * 1024 });

  const refuse = (reply: FastifyReply, status: number, error: string, extra: object = {}) =>
    reply
      .code(status)
      .header("cache-control", "no-store")
      .send({ error, ...extra });

  app.setErrorHandler((error: { statusCode?: number }, _request, reply) => {
    // A body that is not JSON, or too large: what was wrong with its form, never its content.
    const status = error.statusCode !== undefined && error.statusCode < 500 ? error.statusCode : 500;
    return refuse(reply, status, status === 500 ? "internal-error" : "invalid-request");
  });
  app.setNotFoundHandler((_request, reply) => refuse(reply, 404, "not-found"));

  // Before anything is read of a request: who is asking.
  app.addHook("onRequest", async (request, reply) => {
    if (!tokenMatches(request.headers.authorization, options.token)) {
      void reply.header("www-authenticate", "Bearer");
      return refuse(reply, 401, "unauthorized");
    }
    return undefined;
  });

  /** Books a notice once for its loan. The same notice again gets the first booking. */
  function book<S extends z.ZodType>(
    kind: Kind,
    schema: S,
    body: unknown,
    reply: FastifyReply,
    entryOf: (notice: z.infer<S>) => Omit<CoreLedgerEntry, "coreRef" | "bookedAt">,
  ) {
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      // Which fields, and what is wrong with each. Never a value.
      return refuse(reply, 400, "invalid-request", {
        fields: parsed.error.issues.map((issue) => ({
          path: issue.path.join(".") || "body",
          code: issue.code,
        })),
      });
    const wanted = entryOf(parsed.data);
    const existing = entries.find((entry) => entry.type === kind && entry.loanId === wanted.loanId);
    if (existing !== undefined) {
      if (!sameNotice(existing, wanted)) return refuse(reply, 409, "already-booked-differently");
      return reply
        .code(200)
        .header("cache-control", "no-store")
        .send(CoreBooking.parse({ coreRef: existing.coreRef, status: "booked" }));
    }
    const sequence = entries.filter((entry) => entry.type === kind).length + 1;
    const coreRef = `${PREFIX[kind]}-${bankCode}-${String(sequence).padStart(6, "0")}`;
    const entry: CoreLedgerEntry = { ...wanted, coreRef, bookedAt: now().toISOString() };
    entries.push(entry);
    options.store?.save(entries);
    // One line per booking: no client reference, no amount.
    options.log?.(`${options.bank}: booked ${kind} ${coreRef} for loan ${entry.loanId}`);
    return reply
      .code(201)
      .header("cache-control", "no-store")
      .send(CoreBooking.parse({ coreRef, status: "booked" }));
  }

  app.post("/core/disbursements", (request, reply) =>
    book("disbursement", CoreDisbursementRequest, request.body, reply, (notice) => ({
      type: "disbursement",
      loanId: notice.loanId,
      amountMinor: notice.amountMinor,
      currency: notice.currency,
      clientRef: notice.clientRef,
      valueDate: notice.valueDate,
    })),
  );

  app.post("/core/repayments", (request, reply) =>
    book("repayment", CoreRepaymentRequest, request.body, reply, (notice) => ({
      type: "repayment",
      loanId: notice.loanId,
      amountMinor: notice.amountMinor,
      currency: notice.currency,
      source: notice.source,
    })),
  );

  app.get("/core/ledger", (_request, reply) =>
    reply
      .header("cache-control", "no-store")
      .send(CoreLedger.parse({ bank: options.bank, entries: entries.map((entry) => ({ ...entry })) })),
  );

  return app;
}
