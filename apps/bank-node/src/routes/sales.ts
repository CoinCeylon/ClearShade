/*
 * Sales of titles (#39): listings that wait for the lender's approval, and bank-confirmed
 * (Mode A) sales, in which the importer's bank confirms a payment and the lender signs the
 * release.
 *
 * What the platform and Cardano get of a Mode A sale is the hash of its terms and the importer's
 * bank's key. The terms themselves travel from the lender's node to the importer's bank's node,
 * authenticated, and are kept in the two nodes. The importer's bank is never told the loan or
 * the client, and nothing it shows names the lender.
 */
import type { SaleTerms } from "@clearshade/cardano/codecs";
import { blake2b256, canonicalJson, hex, ModeATerms, termsHash, utf8 } from "@clearshade/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import type { ConsoleDeps } from "../console/context.js";
import { fromMoney, iso, toMoney } from "../console/context.js";
import {
  ActionConflict,
  checkAndSign,
  latestTx,
  liveTitle,
  pledgeOf,
  PolicyRefused,
  startCancel,
  txView,
  withTitle,
  type TxRow,
} from "../console/flow.js";
import { PeerUnavailable, sendToPeer, verifyPeerMessage } from "../console/peers.js";
import { inbox, listings, loans } from "../db/schema.js";
import {
  conflict,
  dependencyUnavailable,
  forbidden,
  notFound,
  ProblemError,
  unauthenticated,
} from "../http/errors.js";
import { PlatformProblem } from "../platform/client.js";
import { checkConfirmReleaseTx, checkListTx, pledgeOn } from "../policy/title-actions.js";
import { Id } from "./financing.js";
import { TxStateSchema } from "./loans.js";

const IdParams = z.strictObject({ id: Id });
const Time = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);
const KeyHash = z.string().regex(/^[0-9a-f]{56}$/);
const Money = z.string().regex(/^\d{1,12}\.\d{2}$/);

const Listing = z.strictObject({
  id: Id,
  loanId: Id,
  exporter: z.string().min(1).max(120),
  titleId: Hash,
  mode: z.enum(["atomic_swap", "bank_confirmed"]),
  state: z.enum(["awaiting_approval", "listing", "listed", "cancelling", "cancelled"]),
  buyer: KeyHash,
  expiresAt: Time,
  price: Money.nullable(),
  outstanding: Money,
  loanCurrency: z.string().regex(/^[A-Z]{3}$/),
  buyerBank: z.string().min(1).max(120).nullable(),
  lenderAmount: Money.nullable(),
  termsHash: Hash.nullable(),
  listTx: TxStateSchema.nullable(),
  cancelTx: TxStateSchema.nullable(),
});

const ListingApproval = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("atomic_swap"), lenderAmount: Money }),
  z.strictObject({
    mode: z.literal("bank_confirmed"),
    price: Money,
    lenderAmount: Money,
    currency: z.string().regex(/^[A-Z]{3}$/),
    remittanceAccount: z.string().min(1).max(64),
  }),
]);

const Terms = z.strictObject({
  price: Money,
  lenderAmount: Money,
  currency: z.string().regex(/^[A-Z]{3}$/),
  remittanceAccount: z.string().min(1).max(64),
});
const ModeASale = z.strictObject({
  id: Id,
  role: z.enum(["lender", "importer_bank"]),
  titleId: Hash,
  state: z.enum(["awaiting_payment", "awaiting_signatures", "releasing", "released", "cancelled", "expired"]),
  expiresAt: Time,
  termsHash: Hash,
  terms: Terms.nullable(),
  termsVerified: z.boolean(),
  /** Lender only. An importer's bank is never told the loan or the client. */
  loanId: Id.nullable(),
  exporter: z.string().max(120).nullable(),
  signatures: z.strictObject({
    importerBank: z.boolean(),
    holder: z.boolean(),
    lender: z.boolean().nullable(),
  }),
  tx: TxStateSchema.nullable(),
});

/** What one bank's node tells another about a Mode A sale. No loan, no client, no lender's name. */
export const PeerTerms = z.strictObject({
  listingId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  titleId: Hash,
  buyer: KeyHash,
  /** POSIX milliseconds. */
  expiresAt: z.number().int().positive(),
  terms: ModeATerms,
  termsSalt: Hash,
  termsHash: Hash,
});
export type PeerTerms = z.infer<typeof PeerTerms>;

type ListingRow = typeof listings.$inferSelect;

/** The loan behind a lender's listing. The database holds one for every such row. */
function loanIdOf(row: ListingRow): string {
  if (row.loanId === null) throw notFound("No listing has this ID.");
  return row.loanId;
}

const termsView = (terms: ModeATerms) => ({
  price: toMoney(BigInt(terms.price)),
  lenderAmount: toMoney(BigInt(terms.lender_amount)),
  currency: terms.currency,
  remittanceAccount: terms.remittance_account,
});

/** Turns a policy refusal or a conflict into the problem the officer sees. */
function refusalProblem(error: unknown): never {
  if (error instanceof PolicyRefused)
    throw conflict(
      `The transaction the platform built was refused and was not signed: ${error.reasons.join(", ")}.`,
    );
  if (error instanceof ActionConflict) throw conflict("This cannot be done as things stand on the chain.");
  if (error instanceof PlatformProblem) throw conflict("The platform refused the request.");
  throw error;
}

export function salesRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  const { db, chain } = deps.saga;
  const officer = { access: "officer" } as const;
  const approver = { access: "approver" } as const;
  const nowDate = () => new Date(deps.saga.clock());

  /**
   * Takes the platform's open listings of titles pledged to this bank's loans into the node's
   * own table, as proposals that wait for approval. A platform that does not answer changes
   * nothing: what the node already knows is still shown.
   */
  async function syncListings(): Promise<void> {
    let offered;
    try {
      offered = await deps.platform.getListings();
    } catch {
      return;
    }
    const active = await db.select().from(loans).where(eq(loans.status, "active"));
    for (const listing of offered) {
      const loan = active.find(
        (row) => row.titleId === listing.titleId && row.collateralMethod === "claim_and_pledge",
      );
      if (loan === undefined) continue;
      await db
        .insert(listings)
        .values({
          platformListingId: listing.id,
          role: "lender",
          loanId: loan.id,
          titleId: listing.titleId,
          mode: listing.mode,
          buyer: listing.buyer,
          buyerBank: listing.buyerBank ?? null,
          expiresAt: BigInt(listing.expiresAt),
          price: listing.price === undefined ? null : BigInt(listing.price),
          state: "awaiting_approval",
          createdAt: nowDate(),
          updatedAt: nowDate(),
        })
        .onConflictDoNothing({ target: listings.platformListingId });
    }
  }

  async function listingView(row: ListingRow): Promise<z.infer<typeof Listing>> {
    const loanId = loanIdOf(row);
    const [loan] = await db.select().from(loans).where(eq(loans.id, loanId));
    if (loan === undefined) throw notFound("No listing has this ID.");
    const [request] =
      loan.financingRequestId === null
        ? []
        : await db
            .select({ exporter: inbox.exporter })
            .from(inbox)
            .where(eq(inbox.requestId, loan.financingRequestId));
    const peer = deps.peers.find((candidate) => candidate.keyHash === row.buyerBank);
    const state = ["awaiting_approval", "listing", "listed", "cancelling", "cancelled"].includes(row.state)
      ? (row.state as z.infer<typeof Listing>["state"])
      : row.state === "released" || row.state === "sold" || row.state === "expired"
        ? "cancelled"
        : "listed";
    return {
      id: row.id,
      loanId,
      exporter: request?.exporter ?? "Own loan system",
      titleId: row.titleId,
      mode: row.mode as "atomic_swap" | "bank_confirmed",
      state,
      buyer: row.buyer,
      expiresAt: iso(row.expiresAt),
      price: row.price === null ? null : toMoney(row.price),
      outstanding: toMoney(fromMoney(loan.outstanding)),
      loanCurrency: loan.currency,
      buyerBank: row.buyerBank === null ? null : (peer?.name ?? `Bank key ${row.buyerBank.slice(0, 8)}`),
      lenderAmount: row.lenderAmount === null ? null : toMoney(row.lenderAmount),
      termsHash: row.termsHash,
      listTx: txView(deps, await latestTx(deps, { listingId: row.id }, ["list"])),
      cancelTx: txView(
        deps,
        await latestTx(deps, { listingId: row.id }, ["cancel_listing", "cancel_for_enforce"]),
      ),
    };
  }

  async function lenderListing(id: string): Promise<ListingRow> {
    const [row] = await db
      .select()
      .from(listings)
      .where(and(eq(listings.id, id), eq(listings.role, "lender")));
    if (row === undefined) throw notFound("No listing has this ID.");
    return row;
  }

  app.get(
    "/listings/pending",
    {
      config: officer,
      schema: { tags: ["Sales"], response: { 200: z.strictObject({ items: z.array(Listing) }) } },
    },
    async (_request, reply) => {
      await syncListings();
      const rows = await db
        .select()
        .from(listings)
        .where(
          and(
            eq(listings.role, "lender"),
            inArray(listings.state, ["awaiting_approval", "listing", "listed", "cancelling"]),
          ),
        )
        .orderBy(asc(listings.createdAt));
      const items = [];
      for (const row of rows) items.push(await listingView(row));
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  app.post(
    "/listings/:id/approve",
    {
      config: approver,
      schema: { tags: ["Sales"], params: IdParams, body: ListingApproval, response: { 200: Listing } },
    },
    async (request, reply) => {
      const row = await lenderListing(request.params.id);
      if (row.state !== "awaiting_approval") throw conflict("This listing has already been decided.");
      if (row.mode !== request.body.mode) throw conflict("The listing is not of that kind.");
      const [loan] = await db
        .select()
        .from(loans)
        .where(eq(loans.id, loanIdOf(row)));
      const { key } = await pledgeOf(deps, loanIdOf(row));
      if (loan === undefined || key === null) throw conflict("The loan behind this listing has no pledge.");
      const by = request.session?.officer.id ?? "officer";
      const outstanding = fromMoney(loan.outstanding);
      const lenderAmount = fromMoney(request.body.lenderAmount);

      let terms: SaleTerms;
      let approval: { lenderAmount: number } | { termsHash: string };
      if (request.body.mode === "atomic_swap") {
        // The bank's share is what is owed, or the whole price when the price is less.
        const price = row.price ?? 0n;
        const due = outstanding < price ? outstanding : price;
        if (lenderAmount !== due)
          throw conflict("The bank's share must be what is still owed on the loan, up to the price.");
        terms = {
          buyer: row.buyer,
          expiresAt: row.expiresAt,
          settlement: { kind: "AtomicSwap", price, lenderAmount },
        };
        approval = { lenderAmount: Number(lenderAmount) };
        await db.update(listings).set({ lenderAmount, updatedAt: nowDate() }).where(eq(listings.id, row.id));
      } else {
        const peer = deps.peers.find(
          (candidate) => candidate.keyHash !== undefined && candidate.keyHash === row.buyerBank,
        );
        if (row.buyerBank === null || peer === undefined)
          throw conflict("The importer's bank of this listing is not a bank this node can reach.");
        const parsed = ModeATerms.safeParse({
          price: Number(fromMoney(request.body.price)),
          lender_amount: Number(lenderAmount),
          currency: request.body.currency,
          remittance_account: request.body.remittanceAccount,
        });
        if (!parsed.success) throw conflict("The bank's share cannot be more than the price.");
        // The same terms sent again (after a failure, say) keep their salt, so their hash is the
        // one the importer's bank already holds.
        const sameAsBefore =
          row.terms !== null &&
          row.termsSalt !== null &&
          canonicalJson(row.terms) === canonicalJson(parsed.data);
        const salt = sameAsBefore && row.termsSalt !== null ? row.termsSalt : deps.saga.random(32);
        deps.saga.scrubber.addBytes(salt);
        const hash = hex(termsHash(salt, parsed.data));
        // Stored first: terms that were sent to the other bank must never be lost here.
        await db
          .update(listings)
          .set({ terms: parsed.data, termsSalt: salt, termsHash: hash, lenderAmount, updatedAt: nowDate() })
          .where(eq(listings.id, row.id));
        const message: PeerTerms = {
          listingId: row.platformListingId,
          titleId: row.titleId,
          buyer: row.buyer,
          expiresAt: Number(row.expiresAt),
          terms: parsed.data,
          termsSalt: hex(salt),
          termsHash: hash,
        };
        try {
          await sendToPeer(
            {
              self: deps.bankId,
              peer,
              path: "/api/peer/mode-a-terms",
              body: message,
              nowMs: deps.saga.clock(),
            },
            deps.peerFetch,
          );
        } catch (error) {
          if (error instanceof PeerUnavailable)
            throw dependencyUnavailable(
              "The importer's bank's node did not take the terms. Nothing was signed.",
            );
          throw error;
        }
        terms = {
          buyer: row.buyer,
          expiresAt: row.expiresAt,
          settlement: { kind: "BankConfirmed", buyerBank: row.buyerBank, termsHash: hash },
        };
        // The platform gets the hash and nothing else of the terms.
        approval = { termsHash: hash };
      }

      let tx: TxRow;
      try {
        const title = await liveTitle(deps, row.titleId);
        tx = await checkAndSign(deps, {
          kind: "list",
          loanId: row.loanId,
          listingId: row.id,
          build: () => deps.platform.approveListing(row.platformListingId, approval, `list:${row.id}`),
          check: (cbor, facts) =>
            checkListTx(cbor, { ...withTitle(deps, facts, title, row.titleId), lender: key.keyHash, terms }),
          sign: (cbor) => deps.keys.signWithOneTimeKey(key.accountIndex, cbor, { actor: by }),
          witnessKey: `list:${row.id}:witness`,
        });
      } catch (error) {
        return refusalProblem(error);
      }
      await db
        .update(listings)
        .set({ state: "listing", updatedAt: nowDate() })
        .where(eq(listings.id, row.id));
      request.auditTx = tx.txHash;
      void reply.header("cache-control", "no-store");
      return listingView({
        ...row,
        state: "listing",
        lenderAmount,
        termsHash: "termsHash" in approval ? approval.termsHash : null,
      });
    },
  );

  app.post(
    "/listings/:id/cancel",
    { config: approver, schema: { tags: ["Sales"], params: IdParams, response: { 200: Listing } } },
    async (request, reply) => {
      const row = await lenderListing(request.params.id);
      if (row.state !== "listed") throw conflict("Only a listing that is on the chain can be cancelled.");
      try {
        const tx = await startCancel(deps, row, "cancel_listing", request.session?.officer.id ?? "officer");
        request.auditTx = tx.txHash;
      } catch (error) {
        return refusalProblem(error);
      }
      void reply.header("cache-control", "no-store");
      return listingView({ ...row, state: "cancelling" });
    },
  );

  // Another bank's node, not a browser: no session and no CSRF token, an HMAC instead.
  app.post(
    "/peer/mode-a-terms",
    { config: { access: "peer" }, schema: { tags: ["Peers"], body: PeerTerms } },
    async (request, reply) => {
      const verdict = verifyPeerMessage(deps.peers, request.headers, request.body, deps.saga.clock());
      if (!verdict.ok)
        throw unauthenticated("The message is not from a bank this node knows, or is too old.");
      request.actor = `peer:${verdict.peer.id}`;
      request.auditSubject = request.body.listingId;
      const { body } = request;
      // The hash is recomputed here: terms that do not hash to it are not the agreed terms.
      if (hex(termsHash(Buffer.from(body.termsSalt, "hex"), body.terms)) !== body.termsHash)
        throw new ProblemError("validation-error", {
          detail: "The terms do not hash to the hash that came with them.",
        });

      const [existing] = await db
        .select()
        .from(listings)
        .where(eq(listings.platformListingId, body.listingId));
      if (existing !== undefined) {
        if (existing.role !== "importer_bank" || existing.peerId !== verdict.peer.id)
          throw conflict("This listing is already held from another bank.");
        if (existing.termsHash === body.termsHash) return reply.code(204).send();
        // The lender may correct the terms until this bank has confirmed a payment on them.
        if (existing.state !== "awaiting_payment" || existing.paymentRef !== null)
          throw conflict(
            "Other terms are already held for this listing, and a payment was confirmed on them.",
          );
        await db
          .update(listings)
          .set({
            terms: body.terms,
            termsSalt: Buffer.from(body.termsSalt, "hex"),
            termsHash: body.termsHash,
            expiresAt: BigInt(body.expiresAt),
            updatedAt: nowDate(),
          })
          .where(eq(listings.id, existing.id));
        return reply.code(204).send();
      }
      await db.insert(listings).values({
        platformListingId: body.listingId,
        role: "importer_bank",
        titleId: body.titleId,
        mode: "bank_confirmed",
        buyer: body.buyer,
        buyerBank: bankKeyHash(),
        expiresAt: BigInt(body.expiresAt),
        terms: body.terms,
        termsSalt: Buffer.from(body.termsSalt, "hex"),
        termsHash: body.termsHash,
        peerId: verdict.peer.id,
        state: "awaiting_payment",
        createdAt: nowDate(),
        updatedAt: nowDate(),
      });
      return reply.code(204).send();
    },
  );

  /** This bank's Cardano member key hash, or null for a bank that has none. */
  function bankKeyHash(): string | null {
    try {
      return deps.keys.cardanoMemberKey().keyHash;
    } catch {
      return null;
    }
  }

  async function modeAView(row: ListingRow): Promise<z.infer<typeof ModeASale>> {
    const lender = row.role === "lender";
    const tx = await latestTx(deps, { listingId: row.id }, ["confirm_release"]);
    // Whether the hash this node holds is the one in the listing on Cardano, read now.
    let termsVerified = false;
    let pledged: boolean | null = null;
    try {
      const title = await chain.titleByToken(row.titleId);
      const status = title?.datum.status;
      if (status?.kind === "Listed" && status.terms.settlement.kind === "BankConfirmed") {
        termsVerified = status.terms.settlement.termsHash === row.termsHash;
        pledged = pledgeOn(status) !== null;
      }
    } catch {
      termsVerified = false;
    }
    const confirmed = tx?.status === "confirmed";
    const state: z.infer<typeof ModeASale>["state"] =
      row.state === "released" || confirmed
        ? "released"
        : row.state === "cancelled" || row.state === "cancelling"
          ? "cancelled"
          : row.state === "expired" || row.expiresAt <= BigInt(deps.saga.clock())
            ? "expired"
            : tx === null || tx.status === "expired"
              ? "awaiting_payment"
              : tx.status === "submitted" && tx.confirmations > 0
                ? "releasing"
                : "awaiting_signatures";
    const [loan] = lender && row.loanId ? await db.select().from(loans).where(eq(loans.id, row.loanId)) : [];
    const [request] =
      loan?.financingRequestId == null
        ? []
        : await db
            .select({ exporter: inbox.exporter })
            .from(inbox)
            .where(eq(inbox.requestId, loan.financingRequestId));
    const own = tx !== null && tx.status !== "expired";
    return {
      id: row.id,
      role: lender ? "lender" : "importer_bank",
      titleId: row.titleId,
      state,
      expiresAt: iso(row.expiresAt),
      termsHash: row.termsHash ?? "0".repeat(64),
      terms: row.terms === null ? null : termsView(row.terms as ModeATerms),
      termsVerified,
      loanId: lender ? row.loanId : null,
      exporter: lender ? (request?.exporter ?? null) : null,
      signatures: {
        // What this node knows for certain: its own signature, and a release that is on the chain.
        // The lender's own signature exists only on a release the importer's bank asked for.
        importerBank: own || confirmed,
        holder: confirmed,
        lender: lender ? own : pledged === null ? null : pledged ? confirmed : null,
      },
      tx: txView(deps, tx),
    };
  }

  app.get(
    "/mode-a",
    {
      config: officer,
      schema: { tags: ["Sales"], response: { 200: z.strictObject({ items: z.array(ModeASale) }) } },
    },
    async (_request, reply) => {
      const rows = await db
        .select()
        .from(listings)
        .where(eq(listings.mode, "bank_confirmed"))
        .orderBy(asc(listings.createdAt));
      const items = [];
      // A lender's listing is a Mode A sale once its terms are agreed.
      for (const row of rows)
        if (row.termsHash !== null && row.state !== "awaiting_approval") items.push(await modeAView(row));
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  async function sale(id: string, role: "lender" | "importer_bank"): Promise<ListingRow> {
    const [row] = await db
      .select()
      .from(listings)
      .where(and(eq(listings.id, id), eq(listings.mode, "bank_confirmed")));
    if (row === undefined || row.termsHash === null) throw notFound("No sale has this ID.");
    if (row.role !== role)
      throw forbidden(
        role === "lender"
          ? "Only the lender signs the release."
          : "Only the importer's bank confirms the payment.",
      );
    return row;
  }

  // The importer's bank says the payment is made. Its reference stays here; Cardano gets its hash.
  app.post(
    "/mode-a/:id/confirm-payment",
    {
      config: approver,
      schema: {
        tags: ["Sales"],
        params: IdParams,
        body: z.strictObject({ paymentReference: z.string().trim().min(1).max(64) }),
        response: { 200: ModeASale },
      },
    },
    async (request, reply) => {
      const row = await sale(request.params.id, "importer_bank");
      const memberKeyHash = bankKeyHash();
      if (memberKeyHash === null)
        throw forbidden("This bank has no Cardano member key to confirm a release with.");
      const paymentRef = hex(blake2b256(utf8(request.body.paymentReference)));
      const by = request.session?.officer.id ?? "officer";
      const termsHashHeld = row.termsHash ?? "";
      try {
        const title = await liveTitle(deps, row.titleId);
        const tx = await checkAndSign(deps, {
          kind: "confirm_release",
          listingId: row.id,
          build: () =>
            deps.platform.requestReleaseTransaction(
              row.platformListingId,
              { paymentRef },
              `release:${row.id}:${paymentRef.slice(0, 16)}`,
            ),
          check: (cbor, facts) =>
            checkConfirmReleaseTx(cbor, {
              ...withTitle(deps, facts, title, row.titleId),
              signer: { as: "buyer_bank", bankKeyHash: memberKeyHash, paymentRef },
              termsHash: termsHashHeld,
            }),
          sign: (cbor) => deps.keys.cardanoMemberKey().sign(cbor, { actor: by }),
          witnessKey: `release:${row.id}:witness:bank`,
        });
        request.auditTx = tx.txHash;
      } catch (error) {
        return refusalProblem(error);
      }
      await db
        .update(listings)
        .set({ paymentRef, state: "releasing", updatedAt: nowDate() })
        .where(eq(listings.id, row.id));
      void reply.header("cache-control", "no-store");
      return modeAView({ ...row, paymentRef, state: "releasing" });
    },
  );

  // The lender says the funds arrived and the remainder went to the exporter; its key then signs.
  app.post(
    "/mode-a/:id/sign-release",
    {
      config: approver,
      schema: {
        tags: ["Sales"],
        params: IdParams,
        body: z.strictObject({ fundsReceived: z.literal(true), remainderSent: z.literal(true) }),
        response: { 200: ModeASale },
      },
    },
    async (request, reply) => {
      const row = await sale(request.params.id, "lender");
      const { key } = await pledgeOf(deps, loanIdOf(row));
      if (key === null) throw conflict("The loan behind this sale has no pledge.");
      const by = request.session?.officer.id ?? "officer";
      const termsHashHeld = row.termsHash ?? "";
      try {
        const title = await liveTitle(deps, row.titleId);
        const tx = await checkAndSign(deps, {
          kind: "confirm_release",
          loanId: row.loanId,
          listingId: row.id,
          // The transaction the importer's bank asked for. Without one there is nothing to sign.
          build: () => deps.platform.getReleaseTransaction(row.platformListingId),
          check: (cbor, facts) =>
            checkConfirmReleaseTx(cbor, {
              ...withTitle(deps, facts, title, row.titleId),
              signer: { as: "lender", lender: key.keyHash },
              termsHash: termsHashHeld,
            }),
          sign: (cbor) => deps.keys.signWithOneTimeKey(key.accountIndex, cbor, { actor: by }),
          witnessKey: `release:${row.id}:witness:lender`,
        });
        request.auditTx = tx.txHash;
      } catch (error) {
        if (error instanceof ActionConflict && error.code === "the_platform_has_no_transaction_to_sign")
          throw conflict("The importer's bank has not confirmed the payment yet.");
        return refusalProblem(error);
      }
      await db
        .update(listings)
        .set({ state: "releasing", updatedAt: nowDate() })
        .where(eq(listings.id, row.id));
      void reply.header("cache-control", "no-store");
      return modeAView({ ...row, state: "releasing" });
    },
  );

  done();
}
