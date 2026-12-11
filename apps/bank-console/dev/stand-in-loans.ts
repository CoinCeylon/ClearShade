/*
 * The stand-in node's loan book: the portfolio, one loan with its history, enforcement on default,
 * the bank's claims, the reconciliation alerts, and the check of one shipment by carrier and bill
 * number.
 *
 * Fictional companies, amounts and bill numbers, held in memory. Transaction hashes exist on no
 * chain. `GET /api/portfolio`, `/api/claims`, `/api/alerts` and `POST /api/loans/:id/enforce` are
 * the paths in issues #39 and #40; `GET /api/loans/:id` and `POST /api/shipments/check` are
 * proposals for #39. Kept for work on the screens (see stand-in.ts).
 */
import { createHash, randomBytes } from "node:crypto";

import { normaliseBlNumber, roundUpToWeek } from "@clearshade/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import {
  liveClaim,
  TITLE_1,
  TITLE_2,
  type BookedLoan,
  type FinancingContext,
  type SharedRegistry,
} from "./stand-in-financing.ts";
import { confirmedAt, problemBody, txAt, type StandInTx } from "./stand-in-tx.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const YEAR_MS = 365 * DAY_MS;

const fakeHash = (label: string) => createHash("sha256").update(`stand-in:${label}`).digest("hex");
const randomHash = () => randomBytes(32).toString("hex");

type Tx = { chain: "cardano" | "midnight"; hash: string };
type Event = { kind: string; at: number; tx: Tx | null };

/** A sale of a pledged title that its exporter proposed, and what the bank did about it. */
export type SaleRecord = {
  id: string;
  mode: "atomic_swap" | "bank_confirmed";
  /** The buyer's key hash. */
  buyer: string;
  expiresAt: number;
  /** Mode B: the price the exporter proposed, in tUSD-D. */
  price: string | null;
  /** Mode A: the importer's bank, by its bank ID. */
  buyerBank: string | null;
  lenderAmount?: string;
  termsHash?: string;
  /** The List transaction, from the moment an officer approved. */
  listTx?: StandInTx;
  cancelTx?: StandInTx;
  /** Actions already answered, by idempotency key. */
  answers: Set<string>;
};

export type LoanRecord = BookedLoan & {
  /**
   * Events after the saga: a sale, a repayment, a renewal, a release. An event may lie in the
   * future, as the outcome of a transaction that is still on its way; it shows once its time comes.
   */
  later: Event[];
  /** From when the loan is repaid. May lie in the future, like the events. */
  repaidAt?: number;
  released?: { at: number; tx: string };
  lastRenewedAt?: number;
  sale?: SaleRecord;
  enforcement?: { cancelTx: StandInTx | null; enforceTx: StandInTx };
  /** Answers already given, by idempotency key. */
  answers: Map<string, unknown>;
};

export const isRepaid = (loan: LoanRecord, at: number): boolean =>
  loan.repaidAt !== undefined && loan.repaidAt <= at;
export const isEnforced = (loan: LoanRecord, at: number): boolean =>
  loan.enforcement !== undefined && confirmedAt(loan.enforcement.enforceTx) <= at;
/** Whether the bank's one-time key holds the pledge of the loan's title at a moment. */
export const holdsPledge = (loan: LoanRecord, at: number): boolean =>
  loan.pledgedAt !== null && loan.pledgedAt <= at && !isRepaid(loan, at) && !isEnforced(loan, at);
/** Whether the loan's title is listed on Cardano at a moment. */
export function isListed(loan: LoanRecord, at: number): boolean {
  const sale = loan.sale;
  if (!sale?.listTx || confirmedAt(sale.listTx) > at) return false;
  if (sale.cancelTx && confirmedAt(sale.cancelTx) <= at) return false;
  return holdsPledge(loan, at);
}

type AlertRecord = {
  id: string;
  kind: string;
  raisedAt: number;
  loanId: string | null;
  claimId: string | null;
  acknowledgedAt: number | null;
};

export type LoanBook = { loans: LoanRecord[]; alerts: AlertRecord[]; add: (loan: BookedLoan) => void };

/** A buyer's key hash: 28 bytes. Fictional, like every key and hash here. */
const fakeKeyHash = (label: string) => fakeHash(label).slice(0, 56);

/** The bills the stand-in knows, by carrier code and normalised bill number. Fictional. */
const BILLS: Record<string, { shipment: string; titleId: string | null }> = {
  [`SOLU ${normaliseBlNumber("SOLU-CMB-2612-0017")}`]: { shipment: "shipment-1", titleId: TITLE_1 },
  [`SOLU ${normaliseBlNumber("SOLU-CMB-2612-0009")}`]: { shipment: "shipment-2", titleId: TITLE_2 },
  [`SOLU ${normaliseBlNumber("SOLU-CMB-2601-0005")}`]: { shipment: "shipment-5", titleId: null },
};
/** The carriers in the stand-in's consortium registry. */
const CARRIERS = ["SOLU", "INDO"];

/**
 * Bank A's book at the start: a claim-only loan whose title stays Active (demo script, 2:00), a
 * loan repaid through a sale with its claim released (2:40), an old claim-only loan on a paper
 * bill whose claim is near its one-year limit, two pledged titles whose exporters propose a sale
 * (one atomic swap, one bank-confirmed through Bank C), and a pledged loan in default. The other
 * banks start with none.
 */
export function createLoanBook(bankId: string, now: number): LoanBook {
  const loans: LoanRecord[] = [];
  const alerts: AlertRecord[] = [];
  const book: LoanBook = {
    loans,
    alerts,
    add: (loan) => void loans.push({ ...loan, later: [], answers: new Map() }),
  };
  if (bankId !== "bank-a") return book;

  const booked = (
    loan: Omit<
      BookedLoan,
      | "claimAt"
      | "claimTx"
      | "pledgedAt"
      | "pledgeTx"
      | "bookedAt"
      | "sagaId"
      | "enforceableAfter"
      | "claimExpiresAt"
    >,
  ): LoanRecord => {
    const pledged = loan.collateral === "claim_and_pledge";
    return {
      ...loan,
      sagaId: "",
      claimAt: loan.approvedAt + 4_000,
      claimTx: fakeHash(`claim:${loan.id}`),
      pledgedAt: pledged ? loan.approvedAt + 17_000 : null,
      pledgeTx: pledged ? fakeHash(`pledge:${loan.id}`) : null,
      bookedAt: loan.approvedAt + 19_000,
      enforceableAfter: pledged ? roundUpToWeek(loan.approvedAt + loan.tenorDays * DAY_MS) : null,
      claimExpiresAt: roundUpToWeek(loan.approvedAt + (loan.tenorDays + 30) * DAY_MS),
      later: [],
      answers: new Map(),
    };
  };

  loans.push(
    booked({
      id: "ln-2612-0003",
      exporter: "Southern Coconut Mills (Pvt) Ltd",
      clientRef: "SCM-2026-031",
      collateral: "claim_only",
      titleId: TITLE_2,
      shipment: "shipment-2",
      amount: "18500.00",
      currency: "USD",
      tenorDays: 45,
      // The same moment as the claim on shipment-2 in the registry (stand-in-financing.ts).
      approvedAt: now - 3 * DAY_MS - 4_000,
    }),
  );

  const repaid = booked({
    id: "ln-2611-0042",
    exporter: "Hill Country Cinnamon (Pvt) Ltd",
    clientRef: "HCC-2026-008",
    collateral: "claim_and_pledge",
    titleId: fakeHash("title-4"),
    shipment: "shipment-4",
    amount: "42000.00",
    currency: "USD",
    tenorDays: 30,
    approvedAt: now - 20 * DAY_MS,
  });
  const paidAt = now - 5 * DAY_MS;
  repaid.repaidAt = paidAt + 60_000;
  repaid.released = { at: paidAt + 120_000, tx: fakeHash("release:ln-2611-0042") };
  repaid.later = [
    { kind: "listed", at: now - 6 * DAY_MS, tx: { chain: "cardano", hash: fakeHash("list:ln-2611-0042") } },
    { kind: "payment_received", at: paidAt, tx: { chain: "cardano", hash: fakeHash("buy:ln-2611-0042") } },
    {
      kind: "deposit_burned",
      at: paidAt + 40_000,
      tx: { chain: "cardano", hash: fakeHash("burn:ln-2611-0042") },
    },
    { kind: "repaid", at: repaid.repaidAt, tx: null },
    { kind: "claim_released", at: repaid.released.at, tx: { chain: "midnight", hash: repaid.released.tx } },
  ];
  loans.push(repaid);

  const old = booked({
    id: "ln-2601-0007",
    exporter: "Ruhuna Rubber Products (Pvt) Ltd",
    clientRef: "RRP-2026-002",
    collateral: "claim_only",
    titleId: null,
    shipment: "shipment-5",
    amount: "60000.00",
    currency: "USD",
    tenorDays: 300,
    approvedAt: now - 340 * DAY_MS - 4_000,
  });
  // Renewed once already; it now ends five days before its one-year limit.
  old.lastRenewedAt = now - 12 * DAY_MS;
  old.claimExpiresAt = old.claimAt + YEAR_MS - 5 * DAY_MS;
  old.later = [
    {
      kind: "claim_renewed",
      at: old.lastRenewedAt,
      tx: { chain: "midnight", hash: fakeHash("renew:ln-2601-0007") },
    },
  ];
  loans.push(old);

  const swap = booked({
    id: "ln-2612-0001",
    exporter: "Galle Fort Tea Estates (Pvt) Ltd",
    clientRef: "GFT-2026-019",
    collateral: "claim_and_pledge",
    titleId: fakeHash("title-6"),
    shipment: "shipment-6",
    amount: "52000.00",
    currency: "USD",
    tenorDays: 60,
    approvedAt: now - 10 * DAY_MS,
  });
  swap.sale = {
    id: "ls-2612-0004",
    mode: "atomic_swap",
    buyer: fakeKeyHash("buyer-6"),
    expiresAt: now + 5 * DAY_MS,
    price: "61500.00",
    buyerBank: null,
    answers: new Set(),
  };
  loans.push(swap);

  const confirmed = booked({
    id: "ln-2611-0036",
    exporter: "Kandy Spice Garden (Pvt) Ltd",
    clientRef: "KSG-2026-011",
    collateral: "claim_and_pledge",
    titleId: fakeHash("title-7"),
    shipment: "shipment-7",
    amount: "30000.00",
    currency: "USD",
    tenorDays: 90,
    approvedAt: now - 25 * DAY_MS,
  });
  confirmed.sale = {
    id: "ls-2612-0005",
    mode: "bank_confirmed",
    buyer: fakeKeyHash("buyer-7"),
    expiresAt: now + 7 * DAY_MS,
    price: null,
    buyerBank: "bank-c",
    answers: new Set(),
  };
  loans.push(confirmed);

  // Thirty days' tenor, approved forty-five days ago: the enforcement date has passed.
  loans.push(
    booked({
      id: "ln-2610-0019",
      exporter: "Negombo Seafood Exports (Pvt) Ltd",
      clientRef: "NSE-2026-004",
      collateral: "claim_and_pledge",
      titleId: fakeHash("title-8"),
      shipment: "shipment-8",
      amount: "24000.00",
      currency: "USD",
      tenorDays: 30,
      approvedAt: now - 45 * DAY_MS,
    }),
  );

  alerts.push({
    id: "al-2612-0001",
    kind: "claim_near_cap",
    raisedAt: now - 5 * DAY_MS,
    loanId: old.id,
    claimId: claimId(old),
    acknowledgedAt: null,
  });
  return book;
}

const claimId = (loan: { id: string }) => `cl-${loan.id.slice(3)}`;

const ShipmentBody = z.strictObject({
  carrierCode: z.string().regex(/^[A-Z0-9]{2,10}$/),
  blNumber: z.string().min(1).max(40),
});
const RenewBody = z.strictObject({ expiresAt: z.iso.datetime({ offset: true }) });

export function registerLoans(
  app: FastifyInstance,
  context: Pick<FinancingContext, "bankId" | "now" | "officer"> & {
    registry: SharedRegistry;
    book: LoanBook;
  },
): void {
  const { bankId, now, officer, registry, book } = context;
  const iso = (ms: number) => new Date(ms).toISOString();
  const problem = (reply: FastifyReply, status: number, reason: string) =>
    reply
      .code(status)
      .header("cache-control", "no-store")
      .type("application/problem+json")
      .send(problemBody(status, reason));

  /** The loans whose saga is over. */
  const booked = () => book.loans.filter((loan) => loan.bookedAt <= now());
  const pledgeHeld = (loan: LoanRecord) => holdsPledge(loan, now());
  const isReleased = (loan: LoanRecord) => loan.released !== undefined && loan.released.at <= now();
  const claimState = (loan: LoanRecord) =>
    isReleased(loan) ? "released" : loan.claimExpiresAt <= now() ? "expired" : "live";
  const loanState = (loan: LoanRecord) =>
    isEnforced(loan, now())
      ? "enforced"
      : isRepaid(loan, now())
        ? "repaid"
        : isListed(loan, now())
          ? "listed"
          : "active";

  const view = (loan: LoanRecord) => ({
    id: loan.id,
    exporter: loan.exporter,
    clientRef: loan.clientRef,
    collateral: loan.collateral,
    titleId: loan.titleId,
    // After a sale the title belongs to the buyer, and after enforcement to the bank: Active again.
    titleState:
      loan.titleId === null
        ? null
        : isListed(loan, now())
          ? "listed"
          : pledgeHeld(loan)
            ? "pledged"
            : "active",
    amount: loan.amount,
    currency: loan.currency,
    tenorDays: loan.tenorDays,
    enforceableAfter: loan.enforceableAfter === null ? null : iso(loan.enforceableAfter),
    claimExpiresAt: iso(loan.claimExpiresAt),
    state: loanState(loan),
    claimState: claimState(loan),
  });

  function timeline(loan: LoanRecord) {
    const events: Event[] = [
      { kind: "approved", at: loan.approvedAt, tx: null },
      { kind: "claim_registered", at: loan.claimAt, tx: { chain: "midnight", hash: loan.claimTx } },
      ...(loan.pledgedAt !== null && loan.pledgeTx
        ? [{ kind: "pledged", at: loan.pledgedAt, tx: { chain: "cardano" as const, hash: loan.pledgeTx } }]
        : []),
      ...loan.later,
    ];
    return events
      .filter((event) => event.at <= now())
      .sort((a, b) => a.at - b.at)
      .map((event) => ({ ...event, at: iso(event.at) }));
  }

  const send = (reply: FastifyReply, body: unknown) => reply.header("cache-control", "no-store").send(body);
  type WithId = { Params: { id: string } };

  app.get("/api/portfolio", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const items = booked()
      .sort((a, b) => b.approvedAt - a.approvedAt)
      .map(view);
    return send(reply, { items });
  });

  app.get<WithId>("/api/loans/:id", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const loan = booked().find((candidate) => candidate.id === request.params.id);
    if (!loan) return problem(reply, 404, "No such loan");
    return send(reply, {
      loan: view(loan),
      sagaId: loan.sagaId || null,
      timeline: timeline(loan),
      // The stand-in's Cardano keeps the stand-in's time.
      chainTime: iso(now()),
      enforcement: enforcementOf(loan),
    });
  });

  function enforcementOf(loan: LoanRecord) {
    const enforcement = loan.enforcement;
    if (!enforcement) return null;
    const at = now();
    return {
      cancelTx: enforcement.cancelTx ? txAt(at, enforcement.cancelTx) : null,
      // Enforce is built once the listing is gone.
      enforceTx: at >= enforcement.enforceTx.builtAt ? txAt(at, enforcement.enforceTx) : null,
    };
  }

  app.post<WithId>("/api/loans/:id/enforce", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const loan = booked().find((candidate) => candidate.id === request.params.id);
    if (!loan) return problem(reply, 404, "No such loan");
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8)
      return problem(reply, 400, "An Idempotency-Key is required");
    // The same action sent again gets the state of the one enforcement there is.
    if (loan.answers.has(key)) return reply.send(enforcementOf(loan));
    const at = now();
    if (loan.enforcement) return problem(reply, 409, "This pledge is already being enforced");
    if (loan.enforceableAfter === null || !holdsPledge(loan, at))
      return problem(reply, 409, "Your bank holds no pledge for this loan");
    // The date is on Cardano with the pledge. Nothing here gets round it, for a demo or otherwise.
    if (at < loan.enforceableAfter)
      return problem(reply, 409, "The pledge cannot be enforced before the date agreed for it");
    const sale = loan.sale;
    if (sale?.listTx && confirmedAt(sale.listTx) > at)
      return problem(reply, 409, "A listing of this title is being confirmed. Try again in a moment.");
    // A release the bank has signed is on its way: the title is about to be the buyer's.
    if (
      registry.modeA.some(
        (record) =>
          record.lenderBank === bankId && record.loanId === loan.id && record.lenderSignedAt !== undefined,
      )
    )
      return problem(reply, 409, "Your bank has already signed the release of this title");

    // An open listing is cancelled first; Enforce follows when the cancellation is confirmed.
    let cancelTx: StandInTx | null = null;
    if (sale && isListed(loan, at)) {
      cancelTx = { builtAt: at, hash: randomHash(), signers: [{ signer: "lender", at }] };
      sale.cancelTx = cancelTx;
      loan.later.push({
        kind: "listing_cancelled",
        at: confirmedAt(cancelTx),
        tx: { chain: "cardano", hash: cancelTx.hash },
      });
      for (const record of registry.modeA)
        if (record.lenderBank === bankId && record.loanId === loan.id)
          record.cancelledFrom ??= confirmedAt(cancelTx);
    }
    const start = cancelTx ? confirmedAt(cancelTx) : at;
    const enforceTx: StandInTx = {
      builtAt: start,
      hash: randomHash(),
      signers: [{ signer: "lender", at: start }],
    };
    loan.enforcement = { cancelTx, enforceTx };
    loan.later.push({
      kind: "enforced",
      at: confirmedAt(enforceTx),
      tx: { chain: "cardano", hash: enforceTx.hash },
    });
    loan.answers.set(key, "enforce");
    return reply.send(enforcementOf(loan));
  });

  // The bill number is read from the body, used for one lookup, and neither kept nor logged.
  app.post("/api/shipments/check", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const body = ShipmentBody.safeParse(request.body);
    if (!body.success) return problem(reply, 400, "A carrier code and a bill number are required");
    let bill: string;
    try {
      bill = normaliseBlNumber(body.data.blNumber);
    } catch {
      return problem(reply, 400, "The bill number has characters a bill number cannot have");
    }
    const at = now();
    if (!CARRIERS.includes(body.data.carrierCode))
      return send(reply, {
        carrierRegistered: false,
        registry: { result: "unknown", checkedAt: iso(at) },
        title: null,
      });

    const known = BILLS[`${body.data.carrierCode} ${bill}`];
    // A bill the stand-in has never seen is its own shipment, with no claim and no title.
    const claim = known ? liveClaim(registry, known.shipment, at) : undefined;
    const pledged = claim?.pledgedFrom !== undefined && claim.pledgedFrom <= at;
    return send(reply, {
      carrierRegistered: true,
      // One word and a time. Not whose claim it is, when it was made or when it ends.
      registry: { result: claim ? "already_financed" : "free", checkedAt: iso(at) },
      title: known?.titleId
        ? {
            titleId: known.titleId,
            state: pledged ? "pledged" : "active",
            blockHeight: 3_402_118 + Math.floor((at % DAY_MS) / 20_000),
          }
        : null,
    });
  });

  app.get("/api/claims", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const items = booked()
      // Live claims first, the one that ends soonest at the top.
      .sort((a, b) => Number(isReleased(a)) - Number(isReleased(b)) || a.claimExpiresAt - b.claimExpiresAt)
      .map((loan) => ({
        id: claimId(loan),
        loanId: loan.id,
        exporter: loan.exporter,
        titleId: loan.titleId,
        state: claimState(loan),
        registeredAt: iso(loan.claimAt),
        expiresAt: iso(loan.claimExpiresAt),
        lifetimeCapAt: iso(loan.claimAt + YEAR_MS),
        pledgeHeld: pledgeHeld(loan),
        lastRenewedAt: loan.lastRenewedAt === undefined ? null : iso(loan.lastRenewedAt),
      }));
    return send(reply, { items });
  });

  /** Finds the live claim an action is for, and answers itself when there is none or no key. */
  function claimFor(
    request: { params: { id: string }; headers: Record<string, unknown> },
    reply: FastifyReply,
  ) {
    const loan = booked().find((candidate) => claimId(candidate) === request.params.id);
    if (!loan) return void problem(reply, 404, "No such claim");
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8)
      return void problem(reply, 400, "An Idempotency-Key is required");
    // The same action sent again gets the same answer and does nothing new.
    if (loan.answers.has(key)) return void reply.send(loan.answers.get(key));
    if (claimState(loan) !== "live") return void problem(reply, 409, "This claim is no longer live");
    return { loan, key };
  }

  app.post<WithId>("/api/claims/:id/renew", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const found = claimFor(request, reply);
    if (!found) return reply;
    const { loan, key } = found;
    const body = RenewBody.safeParse(request.body);
    if (!body.success) return problem(reply, 400, "A new expiry date is required");
    const wanted = Date.parse(body.data.expiresAt);
    const cap = loan.claimAt + YEAR_MS;
    if (wanted <= loan.claimExpiresAt)
      return problem(reply, 409, "The new expiry must be later than the present one");
    if (wanted > cap) return problem(reply, 409, "A claim lives one year at most");

    const at = now();
    const tx = randomHash();
    // Rounded up to a whole week, and never past the cap.
    loan.claimExpiresAt = Math.min(roundUpToWeek(wanted), cap);
    loan.lastRenewedAt = at;
    loan.later.push({ kind: "claim_renewed", at, tx: { chain: "midnight", hash: tx } });
    for (const alert of book.alerts)
      if (alert.loanId === loan.id && alert.kind === "claim_near_cap" && alert.acknowledgedAt === null)
        alert.acknowledgedAt = at;
    const answer = { txHash: tx, expiresAt: iso(loan.claimExpiresAt) };
    loan.answers.set(key, answer);
    return reply.send(answer);
  });

  app.post<WithId>("/api/claims/:id/release", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const found = claimFor(request, reply);
    if (!found) return reply;
    const { loan, key } = found;
    // A live pledge must always have a live claim (DESIGN §6.5). The node refuses, whatever the screen shows.
    if (pledgeHeld(loan)) return problem(reply, 409, "Your pledge on Cardano is still active");

    const at = now();
    const tx = randomHash();
    loan.released = { at, tx };
    loan.later.push({ kind: "claim_released", at, tx: { chain: "midnight", hash: tx } });
    for (const claim of registry.claims.get(loan.shipment) ?? [])
      if (claim.bank === bankId && claim.releasedAt === undefined) claim.releasedAt = at;
    const answer = { txHash: tx };
    loan.answers.set(key, answer);
    return reply.send(answer);
  });

  app.get("/api/alerts", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    const at = now();
    const items = book.alerts.map((alert) => ({
      ...alert,
      raisedAt: iso(alert.raisedAt),
      acknowledgedAt: alert.acknowledgedAt === null ? null : iso(alert.acknowledgedAt),
    }));
    // The reconciliation runs on every ten-minute mark.
    return send(reply, { items, lastRunAt: iso(at - (at % (HOUR_MS / 6))) });
  });

  app.post<WithId>("/api/alerts/:id/ack", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const alert = book.alerts.find((candidate) => candidate.id === request.params.id);
    if (!alert) return problem(reply, 404, "No such alert");
    alert.acknowledgedAt ??= now();
    return reply.code(204).send();
  });
}
