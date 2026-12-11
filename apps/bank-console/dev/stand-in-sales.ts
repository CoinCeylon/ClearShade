/*
 * The stand-in node's sales: listings of pledged titles that wait for the lender's approval, and
 * bank-confirmed (Mode A) sales, seen by the lender and by the importer's bank.
 *
 * Fictional companies, keys, amounts and accounts, held in memory. The exporter is not here: its
 * signature arrives by the clock, a moment after it is asked for. The paths are the ones in issue
 * #39; the bodies and answers are proposals. Kept for work on the screens (see stand-in.ts).
 */
import { randomBytes } from "node:crypto";

import { hex, termsHash } from "@clearshade/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";

import type { FinancingContext, ModeARecord, SharedRegistry } from "./stand-in-financing.ts";
import { isListed, isRepaid, type LoanBook, type LoanRecord, type SaleRecord } from "./stand-in-loans.ts";
import { confirmedAt, problemBody, signedAt, txAt, type StandInTx } from "./stand-in-tx.ts";

/** How long the exporter takes to sign: a listing, and a release. */
export const STAND_IN_HOLDER_SIGNS_MS = { listing: 2_000, release: 3_000 } as const;

const randomHash = () => randomBytes(32).toString("hex");
const Money = z.string().regex(/^\d{1,12}\.\d{2}$/);
const minor = (amount: string) => BigInt(amount.replace(".", ""));

const ApprovalBody = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("atomic_swap"), lenderAmount: Money }),
  z.strictObject({
    mode: z.literal("bank_confirmed"),
    price: Money,
    lenderAmount: Money,
    currency: z.enum(["USD", "EUR", "LKR"]),
    remittanceAccount: z.string().min(1).max(64),
  }),
]);
const PaymentBody = z.strictObject({ paymentReference: z.string().min(1).max(64) });
const StatementBody = z.strictObject({ fundsReceived: z.literal(true), remainderSent: z.literal(true) });

export function registerSales(
  app: FastifyInstance,
  context: Pick<FinancingContext, "bankId" | "now" | "officer"> & {
    registry: SharedRegistry;
    book: LoanBook;
    /** The banks' names in the consortium registry, by bank ID. */
    bankNames: Record<string, string>;
  },
): void {
  const { bankId, now, officer, registry, book, bankNames } = context;
  const iso = (ms: number) => new Date(ms).toISOString();
  const problem = (reply: FastifyReply, status: number, reason: string) =>
    reply
      .code(status)
      .header("cache-control", "no-store")
      .type("application/problem+json")
      .send(problemBody(status, reason));
  const send = (reply: FastifyReply, body: unknown) => reply.header("cache-control", "no-store").send(body);
  type WithId = { Params: { id: string } };

  /** The key of an action, or undefined after answering that one is required. */
  function keyOf(request: { headers: Record<string, unknown> }, reply: FastifyReply): string | undefined {
    const key = request.headers["idempotency-key"];
    if (typeof key === "string" && key.length >= 8) return key;
    void problem(reply, 400, "An Idempotency-Key is required");
    return undefined;
  }

  /* Listings of titles pledged to this bank. */

  type Proposed = LoanRecord & { sale: SaleRecord };
  /** The loans with a proposed sale that has not ended in a sale. */
  const proposed = () =>
    book.loans.filter(
      (loan): loan is Proposed => loan.sale !== undefined && loan.bookedAt <= now() && !isRepaid(loan, now()),
    );

  function listingState(sale: SaleRecord, at: number) {
    if (sale.cancelTx) return confirmedAt(sale.cancelTx) <= at ? "cancelled" : "cancelling";
    if (sale.listTx) return confirmedAt(sale.listTx) <= at ? "listed" : "listing";
    return "awaiting_approval";
  }

  function listing(loan: Proposed) {
    const { sale } = loan;
    const at = now();
    return {
      id: sale.id,
      loanId: loan.id,
      exporter: loan.exporter,
      titleId: loan.titleId,
      mode: sale.mode,
      state: listingState(sale, at),
      buyer: sale.buyer,
      expiresAt: iso(sale.expiresAt),
      price: sale.price,
      // Nothing is repaid in the stand-in before the sale, so the whole loan is outstanding.
      outstanding: loan.amount,
      loanCurrency: loan.currency,
      buyerBank: sale.buyerBank ? (bankNames[sale.buyerBank] ?? null) : null,
      lenderAmount: sale.lenderAmount ?? null,
      termsHash: sale.termsHash ?? null,
      listTx: sale.listTx ? txAt(at, sale.listTx) : null,
      cancelTx: sale.cancelTx ? txAt(at, sale.cancelTx) : null,
    };
  }

  app.get("/api/listings/pending", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    return send(reply, {
      items: proposed()
        .sort((a, b) => a.sale.expiresAt - b.sale.expiresAt)
        .map(listing),
    });
  });

  app.post<WithId>("/api/listings/:id/approve", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const loan = proposed().find((candidate) => candidate.sale.id === request.params.id);
    if (!loan) return problem(reply, 404, "No such listing");
    const key = keyOf(request, reply);
    if (!key) return reply;
    const { sale } = loan;
    // The same action sent again gets the listing as it now stands and approves nothing new.
    if (sale.answers.has(key)) return reply.send(listing(loan));
    const body = ApprovalBody.safeParse(request.body);
    if (!body.success || body.data.mode !== sale.mode)
      return problem(reply, 400, "The approval does not fit this listing");
    const at = now();
    if (listingState(sale, at) !== "awaiting_approval")
      return problem(reply, 409, "This listing has already been decided");
    if (loan.titleId === null) return problem(reply, 409, "There is no title to list");

    const listTx: StandInTx = {
      builtAt: at,
      hash: randomHash(),
      // The node signs with the one-time key at once; the exporter signs a moment later.
      signers: [
        { signer: "lender", at },
        { signer: "holder", at: at + STAND_IN_HOLDER_SIGNS_MS.listing },
      ],
    };

    if (body.data.mode === "atomic_swap") {
      if (minor(body.data.lenderAmount) > minor(sale.price ?? "0.00"))
        return problem(reply, 409, "The share cannot be more than the price");
    } else {
      const { price, lenderAmount, currency, remittanceAccount } = body.data;
      if (minor(price) === BigInt(0)) return problem(reply, 409, "The price must be more than zero");
      if (minor(lenderAmount) > minor(price))
        return problem(reply, 409, "The share cannot be more than the price");
      if (!sale.buyerBank) return problem(reply, 409, "This listing names no importer’s bank");
      // The real hash of the real terms object, under a salt that is drawn here and then dropped.
      sale.termsHash = hex(
        termsHash(randomBytes(32), {
          price: Number(minor(price)),
          lender_amount: Number(minor(lenderAmount)),
          currency,
          remittance_account: remittanceAccount,
        }),
      );
      // What the lender's node sends to the importer's bank's node directly. The platform gets the hash.
      registry.modeA.push({
        id: `ma-${sale.id.slice(3)}`,
        lenderBank: bankId,
        buyerBank: sale.buyerBank,
        loanId: loan.id,
        titleId: loan.titleId,
        expiresAt: sale.expiresAt,
        termsHash: sale.termsHash,
        terms: { price, lenderAmount, currency, remittanceAccount },
        listedFrom: confirmedAt(listTx),
        answers: new Set(),
      });
    }

    sale.lenderAmount = body.data.lenderAmount;
    sale.listTx = listTx;
    sale.answers.add(key);
    loan.later.push({
      kind: "listed",
      at: confirmedAt(listTx),
      tx: { chain: "cardano", hash: listTx.hash },
    });
    return reply.send(listing(loan));
  });

  app.post<WithId>("/api/listings/:id/cancel", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const loan = proposed().find((candidate) => candidate.sale.id === request.params.id);
    if (!loan) return problem(reply, 404, "No such listing");
    const key = keyOf(request, reply);
    if (!key) return reply;
    const { sale } = loan;
    if (sale.answers.has(key)) return reply.send(listing(loan));
    const at = now();
    if (!isListed(loan, at)) return problem(reply, 409, "Only a listing that is on Cardano can be cancelled");
    const record = registry.modeA.find((one) => one.lenderBank === bankId && one.loanId === loan.id);
    if (record?.lenderSignedAt !== undefined)
      return problem(reply, 409, "Your bank has already signed the release of this title");

    // The lender alone can cancel, at any time.
    const cancelTx: StandInTx = { builtAt: at, hash: randomHash(), signers: [{ signer: "lender", at }] };
    sale.cancelTx = cancelTx;
    sale.answers.add(key);
    loan.later.push({
      kind: "listing_cancelled",
      at: confirmedAt(cancelTx),
      tx: { chain: "cardano", hash: cancelTx.hash },
    });
    if (record) record.cancelledFrom ??= confirmedAt(cancelTx);
    return reply.send(listing(loan));
  });

  /* Bank-confirmed sales: the lender's view and the importer's bank's view of the same records. */

  const roleIn = (record: ModeARecord) =>
    record.lenderBank === bankId ? "lender" : record.buyerBank === bankId ? "importer_bank" : null;
  /** The sales this bank takes part in, from when their listing is on Cardano. */
  const sales = () =>
    registry.modeA.filter((record) => roleIn(record) !== null && record.listedFrom <= now());

  function releaseTx(record: ModeARecord): StandInTx | null {
    if (record.paidAt === undefined || record.releaseTx === undefined) return null;
    return {
      builtAt: record.paidAt,
      hash: record.releaseTx,
      signers: [
        { signer: "importer_bank", at: record.paidAt },
        { signer: "holder", at: record.paidAt + STAND_IN_HOLDER_SIGNS_MS.release },
        { signer: "lender", at: record.lenderSignedAt },
      ],
    };
  }

  function sale(record: ModeARecord) {
    const at = now();
    const role = roleIn(record);
    const tx = releaseTx(record);
    const state =
      tx && confirmedAt(tx) <= at
        ? "released"
        : record.cancelledFrom !== undefined && record.cancelledFrom <= at
          ? "cancelled"
          : !tx
            ? "awaiting_payment"
            : signedAt(tx) <= at
              ? "releasing"
              : "awaiting_signatures";
    const signed = (signer: string) =>
      tx?.signers.some((one) => one.signer === signer && one.at !== undefined && one.at <= at) ?? false;
    return {
      id: record.id,
      role,
      titleId: record.titleId,
      state,
      expiresAt: iso(record.expiresAt),
      termsHash: record.termsHash,
      // Both banks hold the terms. The stand-in's nodes share them; the real ones check the hash.
      terms: record.terms,
      termsVerified: true,
      // The loan and the client are the lender's own business.
      loanId: role === "lender" ? record.loanId : null,
      exporter:
        role === "lender" ? (book.loans.find((loan) => loan.id === record.loanId)?.exporter ?? null) : null,
      signatures: {
        importerBank: signed("importer_bank"),
        holder: signed("holder"),
        lender: signed("lender"),
      },
      tx: tx ? txAt(at, tx) : null,
    };
  }

  app.get("/api/mode-a", (request, reply) => {
    if (!officer(request, reply, false)) return reply;
    return send(reply, { items: sales().map(sale) });
  });

  app.post<WithId>("/api/mode-a/:id/confirm-payment", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    // Only the importer's bank confirms a payment; to any other bank the sale is not there.
    const record = sales().find((one) => one.id === request.params.id && roleIn(one) === "importer_bank");
    if (!record) return problem(reply, 404, "No such sale");
    const key = keyOf(request, reply);
    if (!key) return reply;
    if (record.answers.has(key)) return reply.send(sale(record));
    // The reference is read and dropped. The real node keeps it and writes only its hash to Cardano.
    if (!PaymentBody.safeParse(request.body).success)
      return problem(reply, 400, "A payment reference is required");
    const at = now();
    if (record.paidAt !== undefined) return problem(reply, 409, "The payment is already confirmed");
    if (record.cancelledFrom !== undefined) return problem(reply, 409, "The listing was cancelled");

    record.paidAt = at;
    record.releaseTx = randomHash();
    record.answers.add(key);
    return reply.send(sale(record));
  });

  app.post<WithId>("/api/mode-a/:id/sign-release", (request, reply) => {
    if (!officer(request, reply, true)) return reply;
    const record = sales().find((one) => one.id === request.params.id && roleIn(one) === "lender");
    if (!record) return problem(reply, 404, "No such sale");
    const key = keyOf(request, reply);
    if (!key) return reply;
    if (record.answers.has(key)) return reply.send(sale(record));
    if (!StatementBody.safeParse(request.body).success)
      return problem(reply, 400, "State that the funds arrived and the remainder was sent");
    const at = now();
    if (record.lenderSignedAt !== undefined) return problem(reply, 409, "The release is already signed");
    if (record.cancelledFrom !== undefined) return problem(reply, 409, "The listing was cancelled");
    if (record.paidAt === undefined)
      return problem(reply, 409, "The importer’s bank has not confirmed the payment");

    record.lenderSignedAt = at;
    record.answers.add(key);

    // With the last signature the release is on its way. When it confirms, the title is the
    // buyer's, the loan is repaid, and the node releases its claim.
    const tx = releaseTx(record)!;
    const releasedAt = confirmedAt(tx);
    const loan = book.loans.find((one) => one.id === record.loanId);
    if (loan) {
      const claimTx = randomHash();
      loan.repaidAt = releasedAt;
      loan.released = { at: releasedAt + 2_000, tx: claimTx };
      loan.later.push(
        { kind: "title_released", at: releasedAt, tx: { chain: "cardano", hash: tx.hash } },
        { kind: "repaid", at: releasedAt + 1_000, tx: null },
        { kind: "claim_released", at: releasedAt + 2_000, tx: { chain: "midnight", hash: claimTx } },
      );
      for (const claim of registry.claims.get(loan.shipment) ?? [])
        if (claim.bank === bankId && claim.releasedAt === undefined) claim.releasedAt = releasedAt + 2_000;
    }
    return reply.send(sale(record));
  });
}
