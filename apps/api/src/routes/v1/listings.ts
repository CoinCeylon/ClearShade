/*
 * Listings: offering a title for sale, and buying it (issue #43; DESIGN §5.4, §7.2, §8.2).
 *
 *   POST /v1/titles/{id}/listings          the holder offers the title to one buyer
 *   POST /v1/listings/{id}/approve         the lender's node approves the sale of a pledged title
 *   POST /v1/listings/{id}/buy-transaction the buyer asks for the Buy its own wallet will sign
 *   GET  /v1/listings                      the caller's listings: as seller, as buyer, or as a bank
 *   GET  /v1/listings/{id}                 one listing, to its parties
 *
 * Who is a party to a listing: the seller, the buyer (the organisation named, or the one whose
 * wallet or custody key the listing is offered to), the bank whose pledge the title carried, and
 * the buyer's bank. To anyone else a listing does not exist (404).
 *
 * What each party is shown is what Cardano shows anyone once the title is listed: the title, the
 * buyer's key, the price and the lender's share of an atomic swap, the terms' hash of a
 * bank-confirmed sale, the expiry. The lender is never named: its organisation is in no answer.
 *
 * The answer to a bank's node is the shape its client reads (`{ listings: [...] }`); the answer
 * to a portal is the shape the web app reads (`{ items: [...] }`).
 */
import { Hex32, KeyHash, ModeATerms, TitleId } from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { listings, organisations, titleEvents, titles, transactions } from "../../db/schema.js";
import {
  dependencyUnavailable,
  notFound,
  ProblemError,
  problemResponses,
  validationError,
} from "../../errors.js";
import { holderKeysOf } from "../../titles/parties.js";
import type { ListingRow } from "../../titles/sale-actions.js";
import { presentTransaction } from "../../transactions/service.js";
import { PendingTransaction } from "./transactions.js";

const digits = z.string().regex(/^[1-9]\d{0,18}$/);
const Buyer = { buyerOrganisationId: z.uuid().optional(), buyerKeyHash: KeyHash.optional() };

const ListingCreate = z
  .discriminatedUnion("settlement", [
    z.strictObject({
      settlement: z.literal("atomic_swap"),
      ...Buyer,
      price: digits.describe("tUSD-D base units. Public on Cardano."),
      expiresAt: z.number().int().positive().describe("POSIX milliseconds; at most 30 days ahead."),
    }),
    z.strictObject({
      settlement: z.literal("bank_confirmed"),
      ...Buyer,
      buyerBankOrganisationId: z
        .uuid()
        .optional()
        .describe(
          "The buyer's bank: a member bank from GET /v1/banks?purpose=settlement. The platform looks up its key in the Cardano registry.",
        ),
      buyerBankKeyHash: KeyHash.optional().describe(
        "Instead of the organisation, or with it: the bank's key in the Cardano registry.",
      ),
      expiresAt: z.number().int().positive(),
      terms: ModeATerms.optional().describe(
        "For a title that is NOT pledged, and required then: the platform hashes these terms, and so sees them. For a pledged title they are refused: its lender sends the hash and nothing else.",
      ),
    }),
  ])
  .describe("Who the title is offered to, how the sale is settled, and until when.");

const ListingStarted = z
  .strictObject({ listingId: z.uuid(), status: z.string(), transactionId: z.uuid().optional() })
  .describe("The listing. A pledged title has no transaction until its lender approves.");

const ApprovalBody = z
  .union([
    z.strictObject({
      lenderAmount: z
        .union([z.number().int().nonnegative(), z.string().regex(/^(0|[1-9]\d{0,18})$/)])
        .describe("The lender's share of the price, in tUSD-D base units. Public on Cardano."),
      lenderWaivesProceeds: z
        .literal(true)
        .optional()
        .describe("Only with a share of 0: the lender says it means to be paid nothing from this sale."),
    }),
    z.strictObject({
      termsHash: Hex32.describe(
        "The hash of the terms the lender agreed. The terms themselves are never sent.",
      ),
    }),
  ])
  .describe("The lender's approval: its share (atomic swap), or the hash of the terms (bank-confirmed).");

const BuyBody = z.strictObject({
  changeAddress: z
    .string()
    .regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/)
    .describe("The wallet's change address."),
  usedAddresses: z
    .array(z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/))
    .max(50)
    .optional()
    .describe(
      "Other addresses of the wallet. Their outputs are read from Cardano; only those of the buyer's key are used.",
    ),
});

const BuyTransaction = z
  .strictObject({
    transactionId: z.uuid(),
    unsignedTx: z
      .string()
      .regex(/^(?:[0-9a-f]{2})+$/)
      .describe("Exactly the bytes the platform stored and will submit."),
    txHash: Hex32,
    validTo: z.iso.datetime(),
  })
  .describe(
    "The Buy for the wallet to check and sign. Its witness goes to POST /v1/transactions/{id}/witnesses.",
  );

const ListingView = z.strictObject({
  id: z.uuid(),
  titleId: TitleId,
  blNumber: z.string().optional(),
  settlement: z.enum(["atomic_swap", "bank_confirmed"]),
  status: z.string().describe("awaiting_lender, pending, open, expired, sold, cancelled or failed."),
  pledged: z.boolean(),
  buyer: z.strictObject({ name: z.string().optional(), keyHash: KeyHash }),
  buyerBank: z
    .strictObject({ id: z.uuid(), name: z.string() })
    .optional()
    .describe("A bank-confirmed sale: the buyer's bank, where the platform knows which member bank it is."),
  seller: z.strictObject({ name: z.string().optional() }).optional(),
  price: z.string().optional(),
  lenderAmount: z.string().optional(),
  termsHash: Hex32.optional(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  transactionId: z.string().optional(),
  buyTransactionId: z.string().optional(),
  fundsConfirmedAt: z.iso.datetime().optional(),
  terms: ModeATerms.optional().describe(
    "A bank-confirmed sale of a title that was not pledged: its terms, to the seller and the buyer's bank.",
  ),
  termsSalt: Hex32.optional().describe("With `terms`: the salt their hash on Cardano was made with."),
  releaseTransactionId: z.string().optional(),
});

const BankListing = z.strictObject({
  id: z.uuid(),
  titleId: TitleId,
  mode: z.enum(["atomic_swap", "bank_confirmed"]),
  buyer: KeyHash,
  expiresAt: z.number().int().describe("POSIX milliseconds."),
  price: z.number().int().optional(),
  buyerBank: KeyHash.optional(),
  status: z.string(),
  pledged: z.boolean(),
  lenderAmount: z.number().int().optional(),
  termsHash: Hex32.optional(),
});

const Listings = z
  .union([
    z.strictObject({ items: z.array(ListingView) }),
    z.strictObject({ listings: z.array(BankListing) }),
  ])
  .describe("To a portal: `items`. To a bank's node: `listings`, as its client reads them.");

const ListQuery = z.strictObject({
  seller: z.literal("me").optional().describe("The caller's own listings."),
  titleId: TitleId.optional(),
  buyer: KeyHash.optional().describe("The offers to a key of the caller's organisation."),
});

const IdParams = z.strictObject({ id: z.uuid() });
const TitleParams = z.strictObject({ id: TitleId });

const Withdrawn = z
  .strictObject({ listingId: z.uuid(), status: z.literal("cancelled") })
  .describe("The proposal was never on Cardano: it is closed, and there is no transaction.");
const Cancellation = PendingTransaction.extend({ transactionId: z.uuid() }).describe(
  "The CancelListing. `transactionId` repeats `id`, under the name the portals read.",
);

const FundsConfirmed = z
  .strictObject({ fundsConfirmedAt: z.iso.datetime() })
  .describe("When the seller said the money had arrived.");

type Role = "seller" | "buyer" | "lender" | "buyer_bank";

export const listingRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const actions = () => {
    const configured = app.deps.titleActions;
    if (configured === undefined)
      throw dependencyUnavailable("The chain provider, the fee sponsor or custody is not configured.");
    return configured;
  };

  async function roleIn(listing: ListingRow, organisationId: string): Promise<Role | undefined> {
    if (listing.sellerOrgId === organisationId) return "seller";
    if (listing.lenderOrgId === organisationId) return "lender";
    if (listing.buyerBankOrgId === organisationId) return "buyer_bank";
    if (
      listing.buyerOrgId === organisationId ||
      (await holderKeysOf(db, organisationId)).includes(listing.buyerKeyHash)
    )
      return "buyer";
    return undefined;
  }

  /** Where a listing stands, read from its transaction and from the title's history on Cardano. */
  async function statusOf(listing: ListingRow): Promise<string> {
    if (listing.status === "awaiting_lender") return "awaiting_lender";
    if (listing.status === "withdrawn") return "cancelled";
    if (listing.transactionId === null) return "pending";
    const [list] = await db.select().from(transactions).where(eq(transactions.id, listing.transactionId));
    if (list === undefined) return "pending";
    if (list.status === "failed" || list.status === "expired") return "failed";
    const history = await db
      .select({ kind: titleEvents.kind, txHash: titleEvents.txHash })
      .from(titleEvents)
      .where(eq(titleEvents.titleId, listing.titleId))
      .orderBy(titleEvents.blockHeight, titleEvents.txIndex);
    const at = history.findIndex((event) => event.kind === "listed" && event.txHash === list.txHash);
    // Not seen on Cardano yet: still on its way.
    if (at === -1) return "pending";
    const after = history.slice(at + 1).map((event) => event.kind);
    // Paid for in tUSD-D, or released by the banks: either way the title went to the buyer.
    if (after.includes("sold") || after.includes("released")) return "sold";
    if (after.length > 0) return "cancelled";
    return listing.expiresAt <= BigInt(app.now().getTime()) ? "expired" : "open";
  }

  async function nameOf(organisationId: string | null): Promise<string | undefined> {
    if (organisationId === null) return undefined;
    const [found] = await db
      .select({ name: organisations.name })
      .from(organisations)
      .where(eq(organisations.id, organisationId));
    return found?.name;
  }

  async function view(listing: ListingRow, role: Role) {
    const [title] = await db
      .select({ blNumber: titles.blNumber })
      .from(titles)
      .where(eq(titles.titleId, listing.titleId));
    const buyerName = await nameOf(listing.buyerOrgId);
    const buyerBankName = await nameOf(listing.buyerBankOrgId);
    const sellerName = role === "buyer" ? await nameOf(listing.sellerOrgId) : undefined;
    return {
      id: listing.id,
      titleId: listing.titleId,
      // The bill number goes to the seller, and to a buyer the seller named as an organisation.
      ...((role === "seller" || (role === "buyer" && listing.buyerOrgId !== null)) && title !== undefined
        ? { blNumber: title.blNumber }
        : {}),
      settlement: listing.mode,
      status: await statusOf(listing),
      pledged: listing.pledged,
      buyer: { ...(buyerName === undefined ? {} : { name: buyerName }), keyHash: listing.buyerKeyHash },
      // The buyer's bank is named to every party: the seller chose it. The lender never is.
      ...(listing.buyerBankOrgId === null || buyerBankName === undefined
        ? {}
        : { buyerBank: { id: listing.buyerBankOrgId, name: buyerBankName } }),
      ...(role === "buyer" ? { seller: sellerName === undefined ? {} : { name: sellerName } } : {}),
      ...(listing.price === null ? {} : { price: listing.price.toString() }),
      ...(listing.lenderAmount === null ? {} : { lenderAmount: listing.lenderAmount.toString() }),
      ...(listing.termsHash === null ? {} : { termsHash: listing.termsHash }),
      createdAt: listing.createdAt.toISOString(),
      expiresAt: new Date(Number(listing.expiresAt)).toISOString(),
      ...(listing.transactionId === null
        ? {}
        : { transactionId: listing.cancelTransactionId ?? listing.transactionId }),
      ...(listing.buyTransactionId === null ? {} : { buyTransactionId: listing.buyTransactionId }),
      ...(listing.fundsConfirmedAt === null
        ? {}
        : { fundsConfirmedAt: listing.fundsConfirmedAt.toISOString() }),
      // Kept for an unpledged title only (a constraint says so): the buyer's bank checks the hash with them.
      ...((role === "seller" || role === "buyer_bank") &&
      listing.modeATerms !== null &&
      listing.termsSalt !== null
        ? { terms: ModeATerms.parse(listing.modeATerms), termsSalt: listing.termsSalt }
        : {}),
      ...(listing.releaseTransactionId === null
        ? {}
        : { releaseTransactionId: listing.releaseTransactionId }),
    };
  }

  async function bankView(listing: ListingRow) {
    return {
      id: listing.id,
      titleId: listing.titleId,
      mode: listing.mode,
      buyer: listing.buyerKeyHash,
      expiresAt: Number(listing.expiresAt),
      ...(listing.price === null ? {} : { price: Number(listing.price) }),
      ...(listing.buyerBankKeyHash === null ? {} : { buyerBank: listing.buyerBankKeyHash }),
      status: await statusOf(listing),
      pledged: listing.pledged,
      ...(listing.lenderAmount === null ? {} : { lenderAmount: Number(listing.lenderAmount) }),
      ...(listing.termsHash === null ? {} : { termsHash: listing.termsHash }),
    };
  }

  app.post(
    "/titles/:id/listings",
    {
      config: { permission: "listing:create", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Offer a title for sale to one buyer. The holder only.",
        description:
          "An unpledged title is listed at once. A pledged title is only proposed: its lender's node is asked to approve, and nothing is built until it does.",
        security: [{ session: [] }],
        params: TitleParams,
        body: ListingCreate,
        response: { 201: ListingStarted, ...problemResponses(400, 401, 403, 404, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const titleActions = actions();
      const body = request.body;
      if ((body.buyerOrganisationId === undefined) === (body.buyerKeyHash === undefined))
        throw validationError([
          { path: "buyerOrganisationId", message: "name the buyer once: an organisation, or a key hash" },
        ]);
      const buyer =
        body.buyerOrganisationId !== undefined
          ? { organisationId: body.buyerOrganisationId }
          : { keyHash: body.buyerKeyHash ?? "" };
      let settlement;
      if (body.settlement === "atomic_swap")
        settlement = { kind: "atomic_swap" as const, price: BigInt(body.price) };
      else {
        if (body.buyerBankOrganisationId === undefined && body.buyerBankKeyHash === undefined)
          throw validationError([
            { path: "buyerBankOrganisationId", message: "name the buyer's bank: a member bank" },
          ]);
        settlement = {
          kind: "bank_confirmed" as const,
          ...(body.buyerBankKeyHash === undefined ? {} : { buyerBankKeyHash: body.buyerBankKeyHash }),
          ...(body.buyerBankOrganisationId === undefined
            ? {}
            : { buyerBankOrganisationId: body.buyerBankOrganisationId }),
          ...(body.terms === undefined ? {} : { terms: body.terms }),
        };
      }
      const started = await titleActions.proposeListing({
        userId: principal.userId,
        organisationId: principal.organisationId,
        titleId: request.params.id,
        buyer,
        expiresAt: body.expiresAt,
        settlement,
        requestId: request.id,
      });
      await audit(request, "listing.create", { type: "listing", id: started.listingId }, "success", {
        titleId: request.params.id,
        status: started.status,
      });
      return reply.code(201).send(started);
    },
  );

  app.post(
    "/listings/:id/approve",
    {
      config: { permission: "listing:approve", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Approve the sale of a title pledged to the caller's bank. The lender's node only.",
        description:
          "Atomic swap: the lender's share of the price. Bank-confirmed: the hash of the terms, and nothing else. The platform then builds the List; the lender's one-time key signs it through POST /v1/transactions/{id}/witnesses.",
        security: [{ apiKey: [] }],
        params: IdParams,
        body: ApprovalBody,
        response: { 201: PendingTransaction, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const titleActions = actions();
      const body = request.body;
      const target = { type: "listing", id: request.params.id };
      try {
        const row = await titleActions.approveListing({
          bankOrganisationId: principal.organisationId,
          listingId: request.params.id,
          approval:
            "termsHash" in body
              ? { kind: "bank_confirmed", termsHash: body.termsHash }
              : {
                  kind: "atomic_swap",
                  lenderAmount: BigInt(body.lenderAmount),
                  ...(body.lenderWaivesProceeds === true ? { lenderWaivesProceeds: true as const } : {}),
                },
          requestId: request.id,
        });
        await audit(request, "listing.approve", target, "success", { transactionId: row.id });
        return await reply.code(201).send(presentTransaction(row, titleActions.slotToDate));
      } catch (error) {
        if (error instanceof ProblemError)
          await audit(request, "listing.approve", target, "denied", { reason: error.slug });
        throw error;
      }
    },
  );

  app.post(
    "/listings/:id/buy-transaction",
    {
      config: { permission: "listing:buy", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Build the Buy for the buyer's own wallet. The buyer only; atomic swap only.",
        description:
          "The wallet pays the price, the fee and the collateral: the fee sponsor has no part in it. The platform reads the wallet's outputs from Cardano; the addresses sent only say where to look. `unsignedTx` is exactly what was stored: the wallet's witness is accepted only over those bytes.",
        security: [{ session: [] }],
        params: IdParams,
        body: BuyBody,
        response: { 201: BuyTransaction, ...problemResponses(400, 401, 403, 404, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No listing has this ID.");
      const titleActions = actions();
      const row = await titleActions.buy({
        organisationId: principal.organisationId,
        listingId: request.params.id,
        changeAddress: request.body.changeAddress,
        ...(request.body.usedAddresses === undefined ? {} : { usedAddresses: request.body.usedAddresses }),
      });
      await audit(request, "listing.buy-transaction", { type: "listing", id: request.params.id }, "success", {
        transactionId: row.id,
      });
      const validTo = row.validToSlot === null ? undefined : titleActions.slotToDate(row.validToSlot);
      return reply.code(201).send({
        transactionId: row.id,
        unsignedTx: row.cborUnsigned,
        txHash: row.txHash ?? "",
        validTo: (validTo ?? app.now()).toISOString(),
      });
    },
  );

  app.post(
    "/listings/:id/cancel",
    {
      config: { permission: "listing:cancel", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Cancel a listing: its holder, its lender's node, or anyone once it has expired.",
        description:
          "A proposal that never reached Cardano is closed without a transaction, by its seller. Otherwise a CancelListing is built: the holder's custody key signs for its member, a holder's own wallet or the lender's node signs through POST /v1/transactions/{id}/witnesses, and after the listing's end only the fee sponsor signs. Anyone else is refused.",
        security: [{ session: [] }, { apiKey: [] }],
        params: IdParams,
        // No body is read: the bank's node sends none, the portals send an empty object.
        response: {
          200: Withdrawn,
          201: Cancellation,
          ...problemResponses(400, 401, 403, 404, 409, 422, 503),
        },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind === "public") throw new ProblemError("forbidden");
      const titleActions = actions();
      const target = { type: "listing", id: request.params.id };
      try {
        const { listing, row } = await titleActions.cancelListing({
          organisationId: principal.organisationId,
          ...(principal.kind === "user" ? { userId: principal.userId } : {}),
          listingId: request.params.id,
          requestId: request.id,
        });
        if (row === undefined) {
          await audit(request, "listing.cancel", target, "success", { withdrawn: true });
          return await reply.code(200).send({ listingId: listing.id, status: "cancelled" as const });
        }
        await audit(request, "listing.cancel", target, "success", { transactionId: row.id });
        return await reply
          .code(201)
          .send({ ...presentTransaction(row, titleActions.slotToDate), transactionId: row.id });
      } catch (error) {
        if (error instanceof ProblemError)
          await audit(request, "listing.cancel", target, "denied", { reason: error.slug });
        throw error;
      }
    },
  );

  app.post(
    "/listings/:id/confirm-funds",
    {
      config: { permission: "listing:create", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Say that the money of a bank-confirmed sale has arrived. The seller only.",
        description:
          "This is the approval the platform's custody signs the release against: without it the holder's key does not sign, whoever asks. It builds no transaction. If the buyer's bank has already asked for the release, custody signs that one now.",
        security: [{ session: [] }],
        params: IdParams,
        body: z.strictObject({ confirmed: z.literal(true) }).describe("Said in so many words."),
        response: { 200: FundsConfirmed, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No listing has this ID.");
      const target = { type: "listing", id: request.params.id };
      try {
        const { fundsConfirmedAt } = await actions().confirmFunds({
          organisationId: principal.organisationId,
          userId: principal.userId,
          listingId: request.params.id,
          requestId: request.id,
        });
        await audit(request, "listing.confirm-funds", target, "success");
        return { fundsConfirmedAt: fundsConfirmedAt.toISOString() };
      } catch (error) {
        if (error instanceof ProblemError)
          await audit(request, "listing.confirm-funds", target, "denied", { reason: error.slug });
        throw error;
      }
    },
  );

  app.post(
    "/listings/:id/release-transaction",
    {
      config: { permission: "tx:build-release", idempotent: true },
      schema: {
        tags: ["Listings"],
        summary: "Build the release of a bank-confirmed sale. The buyer's bank's node only.",
        description:
          "`paymentRef` is the blake2b-256 hash of the bank's payment reference; the reference itself never reaches the platform. Three keys sign: the buyer's bank's, from its node; the holder's, in custody, only once its member has confirmed the funds; and for a pledged title the lender's one-time key, from its node, which is told by `release.signature_requested`. The transaction is valid for `RELEASE_WINDOW_MINUTES` (120 at most) and never past the listing's end; when it lapses the node asks for a new one.",
        security: [{ apiKey: [] }],
        params: IdParams,
        body: z
          .strictObject({ paymentRef: Hex32.describe("The hash of the payment reference, 32 bytes.") })
          .describe("What the release names on Cardano."),
        response: { 201: PendingTransaction, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const titleActions = actions();
      const target = { type: "listing", id: request.params.id };
      try {
        const row = await titleActions.release({
          bankOrganisationId: principal.organisationId,
          listingId: request.params.id,
          paymentRef: request.body.paymentRef,
          requestId: request.id,
        });
        await audit(request, "release-transaction.request", target, "success", { transactionId: row.id });
        return await reply.code(201).send(presentTransaction(row, titleActions.slotToDate));
      } catch (error) {
        if (error instanceof ProblemError)
          await audit(request, "release-transaction.request", target, "denied", { reason: error.slug });
        throw error;
      }
    },
  );

  app.get(
    "/listings/:id/release-transaction",
    {
      config: { permission: "tx:read" },
      schema: {
        tags: ["Listings"],
        summary: "The release under way for a listing, to the two banks that sign it.",
        security: [{ apiKey: [] }],
        params: IdParams,
        response: { 200: PendingTransaction, ...problemResponses(400, 401, 403, 404, 503) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw notFound("No release is under way for this listing.");
      const titleActions = actions();
      const row = await titleActions.findRelease({
        bankOrganisationId: principal.organisationId,
        listingId: request.params.id,
      });
      if (row === undefined) throw notFound("No release is under way for this listing.");
      return presentTransaction(row, titleActions.slotToDate);
    },
  );

  app.get(
    "/listings",
    {
      config: { permission: "listing:read" },
      schema: {
        tags: ["Listings"],
        summary:
          "The caller's listings: its own (`seller=me`), the offers to its key (`buyer=`), or, to a bank's node, the proposals that wait for its approval.",
        security: [{ session: [] }, { apiKey: [] }],
        querystring: ListQuery,
        response: { 200: Listings, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind === "public") throw notFound();
      const organisationId = principal.organisationId;
      if (principal.kind === "api_key") {
        // A bank's node: the proposals that wait for its approval as the lender, and nothing that is
        // over. Its node takes every listing it is given here as one to approve. A sale it confirms
        // as the buyer's bank it reads by ID.
        const rows = await db
          .select()
          .from(listings)
          .where(eq(listings.lenderOrgId, organisationId))
          .orderBy(desc(listings.createdAt));
        const views = await Promise.all(rows.map((row) => bankView(row)));
        return { listings: views.filter((item) => ["awaiting_lender", "failed"].includes(item.status)) };
      }
      const { buyer, titleId } = request.query;
      if (buyer !== undefined) {
        // Offers to a key: only if the key is the caller's organisation's own.
        if (!(await holderKeysOf(db, organisationId)).includes(buyer)) return { items: [] };
        const rows = await db
          .select()
          .from(listings)
          .where(and(eq(listings.buyerKeyHash, buyer), inArray(listings.status, ["listed"])))
          .orderBy(desc(listings.createdAt));
        const items = await Promise.all(rows.map((row) => view(row, "buyer")));
        // An offer exists for its buyer once it is on Cardano, and for as long as it says something.
        return { items: items.filter((item) => ["open", "expired", "sold"].includes(item.status)) };
      }
      const rows = await db
        .select()
        .from(listings)
        .where(
          and(
            eq(listings.sellerOrgId, organisationId),
            titleId === undefined ? undefined : eq(listings.titleId, titleId),
          ),
        )
        .orderBy(desc(listings.createdAt));
      return { items: await Promise.all(rows.map((row) => view(row, "seller"))) };
    },
  );

  app.get(
    "/listings/:id",
    {
      config: { permission: "listing:read" },
      schema: {
        tags: ["Listings"],
        summary: "One listing, to its seller, its buyer, the lender's node or the buyer's bank's node.",
        security: [{ session: [] }, { apiKey: [] }],
        params: IdParams,
        response: {
          200: ListingView.describe("The listing, as a party to it may see it. The lender is never named."),
          ...problemResponses(400, 401, 403, 404),
        },
      },
    },
    async (request) => {
      const principal = request.principal;
      const [listing] = await db.select().from(listings).where(eq(listings.id, request.params.id));
      const role =
        listing === undefined || principal.kind === "public"
          ? undefined
          : await roleIn(listing, principal.organisationId);
      if (listing === undefined || role === undefined) throw notFound("No listing has this ID.");
      return view(listing, role);
    },
  );
  done();
};
