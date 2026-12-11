/*
 * The stand-in node's financing data: requests, the node's checks, approval and the saga.
 *
 * Fictional companies and shipments, held in memory. The saga here is a clock: it moves through
 * the steps of DESIGN §7.1 by the seconds since approval, so the screens can be watched and
 * tested. Transaction hashes are random and exist on no chain, so explorer links lead nowhere.
 *
 * The paths are the ones in issue #39. TODO(#39): delete with the rest of this folder.
 */
import { createHash, randomBytes } from "node:crypto";

import { roundUpToWeek } from "@clearshade/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { problemBody } from "./stand-in-tx.ts";

const DAY_MS = 86_400_000;

/**
 * One claim on a shipment: who made it, when, from when the title is also pledged (if at all), and
 * when the bank released it (if it has).
 */
export type RegistryClaim = { bank: string; at: number; pledgedFrom?: number; releasedAt?: number };
type Claim = RegistryClaim;

/**
 * One bank-confirmed (Mode A) sale, as the lender's node and the importer's bank's node both know
 * it. In the real system the lender's node sends the terms to the other node directly; here the
 * nodes of one run share this record.
 */
export type ModeARecord = {
  id: string;
  lenderBank: string;
  buyerBank: string;
  loanId: string;
  titleId: string;
  expiresAt: number;
  termsHash: string;
  terms: { price: string; lenderAmount: string; currency: string; remittanceAccount: string };
  /** From when the listing is on Cardano. */
  listedFrom: number;
  /** When the importer's bank confirmed the payment, and its node asked for the release and signed it. */
  paidAt?: number;
  lenderSignedAt?: number;
  releaseTx?: string;
  cancelledFrom?: number;
  /** Actions already answered, by idempotency key. */
  answers: Set<string>;
};

/**
 * What the stand-in nodes of one run share: the stand-in for the financing registry on Midnight
 * (and for what Cardano shows of a pledge), and the Mode A sales the nodes tell each other about.
 */
export type SharedRegistry = { claims: Map<string, Claim[]>; modeA: ModeARecord[] };

/**
 * A registry with Bank A's claims already in it. Two are claim only: a traditional loan on the
 * second shipment, whose title stays Active on Cardano (demo script, 2:00), and an old loan on a
 * paper bill whose claim is near its one-year limit. Three come with a pledge: two titles whose
 * exporters propose a sale, and one loan in default. They match the loans in stand-in-loans.ts.
 */
export function createRegistry(now: number): SharedRegistry {
  const pledged = (days: number) => ({
    bank: "bank-a",
    at: now - days * DAY_MS,
    pledgedFrom: now - days * DAY_MS,
  });
  return {
    claims: new Map([
      ["shipment-2", [{ bank: "bank-a", at: now - 3 * DAY_MS }]],
      ["shipment-5", [{ bank: "bank-a", at: now - 340 * DAY_MS }]],
      ["shipment-6", [pledged(10)]],
      ["shipment-7", [pledged(25)]],
      ["shipment-8", [pledged(45)]],
    ]),
    modeA: [],
  };
}

/** The live claim on a shipment at a moment: the first one registered that is not released. */
export function liveClaim(registry: SharedRegistry, shipment: string, at: number): Claim | undefined {
  return (registry.claims.get(shipment) ?? [])
    .filter((claim) => claim.at <= at && (claim.releasedAt === undefined || claim.releasedAt > at))
    .sort((a, b) => a.at - b.at)[0];
}

/** A loan the stand-in booked when an officer approved a request. Kept in memory, like everything here. */
export type BookedLoan = {
  id: string;
  sagaId: string;
  exporter: string;
  clientRef: string;
  collateral: "claim_and_pledge" | "claim_only";
  titleId: string | null;
  shipment: string;
  amount: string;
  currency: "USD" | "EUR" | "LKR";
  tenorDays: number;
  approvedAt: number;
  claimAt: number;
  claimTx: string;
  pledgedAt: number | null;
  pledgeTx: string | null;
  /** From when the saga is over and the loan is in the book. */
  bookedAt: number;
  enforceableAfter: number | null;
  claimExpiresAt: number;
};

type CheckId =
  | "title_active"
  | "carrier_registered"
  | "holder_matches"
  | "bill_number_matches"
  | "title_found_by_lookup"
  | "report_signature";

type SagaRecord = {
  id: string;
  loanId: string;
  collateral: "claim_and_pledge" | "claim_only";
  approvedAt: number;
  idempotencyKey: string;
  result: { sagaId: string; enforceableAfter: string | null; claimExpiresAt: string };
  claimTx: string;
  pledgeTx: string;
};

type RequestRecord = {
  id: string;
  receivedAt: number;
  exporter: string;
  titleId: string | null;
  kind: "pledge" | "invoice_finance";
  shipment: string;
  /** A check that fails for this request, to show a refusal that is not about financing. */
  flaw?: CheckId;
  declined?: boolean;
  saga?: SagaRecord;
};

const fakeHash = (label: string) => createHash("sha256").update(`stand-in:${label}`).digest("hex");
const randomHash = () => randomBytes(32).toString("hex");

export const TITLE_1 = fakeHash("title-1");
export const TITLE_2 = fakeHash("title-2");
const TITLE_3 = fakeHash("title-3");

function seed(bankId: string, now: number): RequestRecord[] {
  const HOUR = 3_600_000;
  if (bankId === "bank-a")
    return [
      {
        id: "fr-2612-0017",
        receivedAt: now - 2 * HOUR,
        exporter: "Ceylon Spice Exports (Pvt) Ltd",
        titleId: TITLE_1,
        kind: "pledge",
        shipment: "shipment-1",
      },
      {
        id: "fr-2612-0011",
        receivedAt: now - 26 * HOUR,
        exporter: "Lanka Tea Traders (Pvt) Ltd",
        titleId: TITLE_3,
        kind: "pledge",
        shipment: "shipment-3",
        flaw: "report_signature",
      },
    ];
  if (bankId === "bank-b")
    return [
      {
        id: "fr-2612-0018",
        receivedAt: now - HOUR,
        exporter: "Ceylon Spice Exports (Pvt) Ltd",
        titleId: TITLE_1,
        kind: "invoice_finance",
        shipment: "shipment-1",
      },
      {
        id: "fr-2612-0009",
        receivedAt: now - 30 * HOUR,
        exporter: "Southern Coconut Mills (Pvt) Ltd",
        titleId: TITLE_2,
        kind: "pledge",
        shipment: "shipment-2",
      },
    ];
  return [];
}

/* The saga's clock, in milliseconds after approval. */
const CLAIM_AT = 4_000;
const PLEDGE_CHECKED_AT = 6_000;
const PLEDGE_SENT_AT = 8_000;
const CONFIRMATION_EVERY = 3_000;
const PLEDGE_CONFIRMED_AT = PLEDGE_SENT_AT + 3 * CONFIRMATION_EVERY;
const DISBURSED_AFTER = 2_000;

export const STAND_IN_SAGA_MS = {
  claim: CLAIM_AT,
  pledgeConfirmed: PLEDGE_CONFIRMED_AT,
  done: PLEDGE_CONFIRMED_AT + DISBURSED_AFTER,
  doneClaimOnly: CLAIM_AT + DISBURSED_AFTER,
} as const;

const ApprovalBody = z.strictObject({
  collateral: z.enum(["claim_and_pledge", "claim_only"]),
  amount: z.string().regex(/^[1-9]\d{0,11}(\.\d{2})?$/),
  currency: z.enum(["USD", "EUR", "LKR"]),
  tenorDays: z.number().int().min(1).max(365),
  clientRef: z.string().min(1).max(60),
  terms: z.string().max(2000),
});
const DeclineBody = z.strictObject({ reason: z.string().min(1).max(500) });

export type FinancingContext = {
  bankId: string;
  now: () => number;
  registry: SharedRegistry;
  /** Answers 401 or 403 itself and returns false when the caller may not go on. */
  officer: (request: FastifyRequest, reply: FastifyReply, write: boolean) => boolean;
  /** Called once for each approval whose claim will stand, with the loan to put in the book. */
  onLoan?: (loan: BookedLoan) => void;
};

export function registerFinancing(app: FastifyInstance, context: FinancingContext): void {
  const { bankId, now, registry, officer, onLoan } = context;
  const requests = seed(bankId, now());
  const iso = (ms: number) => new Date(ms).toISOString();

  const problem = (reply: FastifyReply, status: number, reason: string) =>
    reply
      .code(status)
      .header("cache-control", "no-store")
      .type("application/problem+json")
      .send(problemBody(status, reason));

  function sagaOf(record: SagaRecord, shipment: string) {
    const at = now();
    const elapsed = at - record.approvedAt;
    const pledged = record.collateral === "claim_and_pledge";
    const base = {
      id: record.id,
      requestId: requests.find((request) => request.saga === record)!.id,
      loanId: null as string | null,
      collateral: record.collateral,
      recovered: false,
      claimTxHash: null as string | null,
      pledge: null as null | {
        status: string;
        txHash: string | null;
        confirmations?: { have: number; need: number };
        validTo?: string;
      },
      releaseTxHash: null,
      updatedAt: iso(Math.min(at, record.approvedAt + STAND_IN_SAGA_MS.done)),
    };
    if (elapsed < 1_000) return { ...base, state: "running", step: 5 };
    if (elapsed < CLAIM_AT) return { ...base, state: "running", step: 6 };

    // Another bank's claim was there first: the registry refuses this one.
    if (liveClaim(registry, shipment, record.approvedAt + CLAIM_AT)?.bank !== bankId)
      return { ...base, state: "refused", step: 6 };

    const claimed = { ...base, claimTxHash: record.claimTx };
    if (!pledged) {
      return elapsed < STAND_IN_SAGA_MS.doneClaimOnly
        ? { ...claimed, state: "running", step: 11 }
        : { ...claimed, state: "completed", step: 11, loanId: record.loanId };
    }
    const validTo = iso(record.approvedAt + CLAIM_AT + 600_000);
    if (elapsed < PLEDGE_CHECKED_AT)
      return { ...claimed, state: "running", step: 7, pledge: { status: "built", txHash: null, validTo } };
    if (elapsed < PLEDGE_SENT_AT)
      return { ...claimed, state: "running", step: 8, pledge: { status: "built", txHash: null, validTo } };
    if (elapsed < PLEDGE_CONFIRMED_AT) {
      const have = Math.floor((elapsed - PLEDGE_SENT_AT) / CONFIRMATION_EVERY);
      const pledge = { status: "submitted", txHash: record.pledgeTx, confirmations: { have, need: 3 } };
      return { ...claimed, state: "running", step: 9, pledge };
    }
    const pledge = { status: "confirmed", txHash: record.pledgeTx, confirmations: { have: 3, need: 3 } };
    return elapsed < STAND_IN_SAGA_MS.done
      ? { ...claimed, state: "running", step: 11, pledge }
      : { ...claimed, state: "completed", step: 11, loanId: record.loanId, pledge };
  }

  function statusOf(request: RequestRecord): string {
    if (request.declined) return "declined";
    if (!request.saga) return "awaiting_decision";
    const { state } = sagaOf(request.saga, request.shipment);
    return state === "completed" ? "financed" : state === "running" ? "in_progress" : "stopped";
  }

  const summary = (request: RequestRecord) => ({
    id: request.id,
    receivedAt: iso(request.receivedAt),
    exporter: request.exporter,
    titleId: request.titleId,
    kind: request.kind,
    status: statusOf(request),
    sagaId: request.saga?.id ?? null,
  });

  function dueDiligence(request: RequestRecord) {
    // Once decided, the report is the one the decision was made on.
    const at = request.saga ? request.saga.approvedAt : now();
    const claim = request.saga ? undefined : liveClaim(registry, request.shipment, at);
    const titlePledged = claim?.pledgedFrom !== undefined && claim.pledgedFrom <= at;
    const ids: CheckId[] =
      request.kind === "invoice_finance"
        ? ["title_found_by_lookup", "title_active", "carrier_registered", "bill_number_matches"]
        : ["title_active", "carrier_registered", "holder_matches", "bill_number_matches", "report_signature"];
    return {
      request: summary(request),
      checks: ids.map((id) => ({
        id,
        result: id === request.flaw || (id === "title_active" && titlePledged) ? "fail" : "pass",
        checkedAt: iso(at),
        ...(id === "title_active" ? { blockHeight: 3_402_118 + Math.floor((at % DAY_MS) / 20_000) } : {}),
        ...(id === "carrier_registered" ? { carrierCode: "SOLU" } : {}),
        ...(id === "report_signature"
          ? { reportHash: fakeHash(`report:${request.id}`), checkerKey: fakeHash("checker-key") }
          : {}),
      })),
      registry: { result: claim ? "already_financed" : "free", checkedAt: iso(at) },
    };
  }

  const find = (id: unknown) => requests.find((request) => request.id === id);
  type WithId = { Params: { id: string } };

  app.get<{ Querystring: { status?: string } }>("/api/inbox", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const wanted = request.query.status;
    const items = requests
      .map(summary)
      .filter((item) => !wanted || item.status === wanted)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    return reply.header("cache-control", "no-store").send({ items, feedReachable: true });
  });

  app.get<WithId>("/api/inbox/:id/due-diligence", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const found = find(request.params.id);
    if (!found) return problem(reply, 404, "No such request");
    return reply.header("cache-control", "no-store").send(dueDiligence(found));
  });

  app.post<WithId>("/api/inbox/:id/approve", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const found = find(request.params.id);
    if (!found) return problem(reply, 404, "No such request");
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8)
      return problem(reply, 400, "An Idempotency-Key is required");
    const body = ApprovalBody.safeParse(request.body);
    if (!body.success) return problem(reply, 400, "The approval is not complete");

    // The same action sent again gets the same answer and starts nothing new.
    if (found.saga?.idempotencyKey === key) return reply.send(found.saga.result);
    if (found.saga || found.declined) return problem(reply, 409, "This request has already been decided");

    const report = dueDiligence(found);
    if (report.registry.result !== "free" || report.checks.some((check) => check.result !== "pass"))
      return problem(reply, 409, "The checks no longer pass");
    if (body.data.collateral === "claim_and_pledge" && !found.titleId)
      return problem(reply, 409, "There is no title to pledge");

    const at = now();
    const pledged = body.data.collateral === "claim_and_pledge";
    const id = `saga-${randomBytes(6).toString("hex")}`;
    // The notes are read and then dropped. The loan itself goes into the book in memory (onLoan).
    const loanId = `ln-${randomBytes(4).toString("hex")}`;
    found.saga = {
      id,
      loanId,
      collateral: body.data.collateral,
      approvedAt: at,
      idempotencyKey: key,
      result: {
        sagaId: id,
        enforceableAfter: pledged ? iso(roundUpToWeek(at + body.data.tenorDays * DAY_MS)) : null,
        claimExpiresAt: iso(roundUpToWeek(at + (body.data.tenorDays + 30) * DAY_MS)),
      },
      claimTx: randomHash(),
      pledgeTx: randomHash(),
    };
    const claims = registry.claims.get(found.shipment) ?? [];
    claims.push({
      bank: bankId,
      at: at + CLAIM_AT,
      ...(pledged ? { pledgedFrom: at + PLEDGE_CONFIRMED_AT } : {}),
    });
    registry.claims.set(found.shipment, claims);

    // A claim that another bank registered a moment earlier wins; then there is no loan to book.
    if (liveClaim(registry, found.shipment, at + CLAIM_AT)?.bank === bankId) {
      onLoan?.({
        id: loanId,
        sagaId: id,
        exporter: found.exporter,
        clientRef: body.data.clientRef,
        collateral: body.data.collateral,
        titleId: found.titleId,
        shipment: found.shipment,
        amount: body.data.amount.includes(".") ? body.data.amount : `${body.data.amount}.00`,
        currency: body.data.currency,
        tenorDays: body.data.tenorDays,
        approvedAt: at,
        claimAt: at + CLAIM_AT,
        claimTx: found.saga.claimTx,
        pledgedAt: pledged ? at + PLEDGE_CONFIRMED_AT : null,
        pledgeTx: pledged ? found.saga.pledgeTx : null,
        bookedAt: at + (pledged ? STAND_IN_SAGA_MS.done : STAND_IN_SAGA_MS.doneClaimOnly),
        enforceableAfter: pledged ? roundUpToWeek(at + body.data.tenorDays * DAY_MS) : null,
        claimExpiresAt: roundUpToWeek(at + (body.data.tenorDays + 30) * DAY_MS),
      });
    }
    return reply.send(found.saga.result);
  });

  app.post<WithId>("/api/inbox/:id/decline", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const found = find(request.params.id);
    if (!found) return problem(reply, 404, "No such request");
    if (!DeclineBody.safeParse(request.body).success) return problem(reply, 400, "A reason is required");
    if (found.saga) return problem(reply, 409, "This request has already been approved");
    found.declined = true;
    return reply.code(204).send();
  });

  app.get<WithId>("/api/sagas/:id", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const found = requests.find((candidate) => candidate.saga?.id === request.params.id);
    if (!found?.saga) return problem(reply, 404, "No such saga");
    return reply.header("cache-control", "no-store").send(sagaOf(found.saga, found.shipment));
  });
}
