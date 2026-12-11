/*
 * The bank's loans and its claims in the financing registry (#39): the portfolio, one loan, the
 * check of one shipment, enforcement on default, renewing a claim (#27) and releasing one
 * through the guard.
 *
 * Amounts, clients, tenors and terms are shown to the bank's own officers and go nowhere else.
 * What Cardano and Midnight show of a loan is read from the chains at the moment of the request.
 */
import { slotToPosixMs, type TitleStatus } from "@clearshade/cardano/codecs";
import { ClaimExpired, ExpiryBeyondCap, MidnightError } from "@clearshade/midnight";
import { normaliseBlNumber } from "@clearshade/shared";
import { asc, eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import type { ConsoleDeps } from "../console/context.js";
import { hashOrNull, iso, isoOfBlockTime } from "../console/context.js";
import { registryResult } from "../console/due-diligence.js";
import {
  ActionConflict,
  latestTx,
  pledgeOf,
  PolicyRefused,
  releaseLoanClaim,
  renewLoanClaim,
  startCancel,
  startEnforce,
  startReleasePledge,
  txView,
} from "../console/flow.js";
import { chainTxs, claims, inbox, listings, loans, sagaEvents, sagas } from "../db/schema.js";
import { conflict, dependencyUnavailable, notFound } from "../http/errors.js";
import { MidnightNotReady } from "../midnight/client.js";
import { PlatformProblem } from "../platform/client.js";
import { ReleaseRefused } from "../policy/release-guard.js";
import { pledgeOn } from "../policy/title-actions.js";
import { roundUpToWeekSeconds } from "../reconcile/decide.js";
import { Id } from "./financing.js";

const IdParams = z.strictObject({ id: Id });
const Time = z.iso.datetime({ offset: true });
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

const TITLE_STATES = ["active", "pledged", "listed", "surrender_requested", "retired"] as const;
type TitleState = (typeof TITLE_STATES)[number];
const CLAIM_STATES = ["live", "released", "expired"] as const;

const Loan = z.strictObject({
  id: Id,
  exporter: z.string().min(1).max(120),
  clientRef: z.string().max(60),
  collateral: z.enum(["claim_and_pledge", "claim_only"]),
  titleId: Hash.nullable(),
  titleState: z.enum(TITLE_STATES).nullable(),
  amount: z.string().regex(/^\d{1,12}(\.\d{2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  tenorDays: z.number().int().min(1),
  enforceableAfter: Time.nullable(),
  claimExpiresAt: Time,
  state: z.enum(["active", "listed", "repaid", "enforced"]),
  claimState: z.enum(CLAIM_STATES),
});
type Loan = z.infer<typeof Loan>;

const TxState = z.strictObject({
  status: z.enum(["built", "signed", "submitted", "confirmed", "expired", "failed"]),
  txHash: Hash.nullable(),
  confirmations: z.strictObject({ have: z.number().int().min(0), need: z.number().int().min(1) }).optional(),
  validTo: Time.optional(),
});
export const TxStateSchema = TxState;
const Enforcement = z.strictObject({ cancelTx: TxState.nullable(), enforceTx: TxState.nullable() });
const PledgeRelease = z.strictObject({ releaseTx: TxState.nullable() });

const LOAN_EVENTS = [
  "approved",
  "claim_registered",
  "pledged",
  "listed",
  "listing_cancelled",
  "payment_received",
  "deposit_burned",
  "repaid",
  "pledge_released",
  "title_released",
  "claim_renewed",
  "claim_released",
  "enforced",
] as const;
const LoanEvent = z.strictObject({
  kind: z.enum(LOAN_EVENTS),
  at: Time,
  tx: z.strictObject({ chain: z.enum(["cardano", "midnight"]), hash: Hash }).nullable(),
});
const LoanDetail = z.strictObject({
  loan: Loan,
  sagaId: Id.nullable(),
  timeline: z.array(LoanEvent),
  chainTime: Time.nullable(),
  enforcement: Enforcement.nullable(),
});

const Claim = z.strictObject({
  id: Id,
  loanId: Id.nullable(),
  exporter: z.string().max(120).nullable(),
  titleId: Hash.nullable(),
  state: z.enum(CLAIM_STATES),
  registeredAt: Time,
  expiresAt: Time,
  lifetimeCapAt: Time,
  pledgeHeld: z.boolean(),
  lastRenewedAt: Time.nullable(),
});

const ShipmentQuery = z.strictObject({
  carrierCode: z.string().regex(/^[A-Z0-9]{2,10}$/),
  blNumber: z.string().min(1).max(40),
});
const ShipmentCheck = z.strictObject({
  carrierRegistered: z.boolean(),
  registry: z.strictObject({ result: z.enum(["free", "already_financed", "unknown"]), checkedAt: Time }),
  title: z.strictObject({ titleId: Hash, state: z.enum(TITLE_STATES) }).nullable(),
});

const titleStateOf = (status: TitleStatus): TitleState =>
  status.kind === "Active" ? "active" : status.kind === "Pledged" ? "pledged" : "listed";

type LoanRow = typeof loans.$inferSelect;
type ClaimRow = typeof claims.$inferSelect;

export function loanRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  const { db, chain } = deps.saga;
  const officer = { access: "officer" } as const;
  const approver = { access: "approver" } as const;

  /** Midnight's block time, or the node's clock when the indexer does not answer. */
  async function blockTime(): Promise<bigint> {
    try {
      return await deps.saga.midnight.reader.latestBlockTime();
    } catch {
      return BigInt(Math.floor(deps.saga.clock() / 1000));
    }
  }

  /** The title as Cardano shows it now: its state, and whether it is pledged to this key. Null when unreadable. */
  async function titleNow(titleId: string | null, keyHash: string | null) {
    if (titleId === null || deps.saga.cardano === null) return null;
    try {
      const title = await chain.titleByToken(titleId);
      if (title === null) return { state: "retired" as TitleState, held: false, listed: false };
      const pledge = pledgeOn(title.datum.status);
      return {
        state: titleStateOf(title.datum.status),
        held: keyHash !== null && pledge?.lender === keyHash,
        listed: title.datum.status.kind === "Listed",
      };
    } catch {
      return null;
    }
  }

  const claimState = (claim: ClaimRow | undefined, now: bigint): (typeof CLAIM_STATES)[number] =>
    claim === undefined || claim.status === "released"
      ? "released"
      : claim.expiresAt <= now
        ? "expired"
        : "live";

  async function loanView(
    loan: LoanRow,
    claim: ClaimRow | undefined,
    exporter: string | null,
    now: bigint,
  ): Promise<Loan> {
    const { key } = await pledgeOf(deps, loan.id);
    const title = await titleNow(loan.titleId, key?.keyHash ?? null);
    const state =
      loan.status === "repaid" || loan.status === "enforced"
        ? loan.status
        : title?.listed && title.held
          ? "listed"
          : "active";
    return {
      id: loan.id,
      exporter: exporter ?? "Own loan system",
      clientRef: loan.clientRef.slice(0, 60),
      collateral: loan.collateralMethod,
      titleId: loan.titleId,
      titleState: title?.state ?? null,
      amount: loan.amount,
      currency: loan.currency,
      tenorDays: loan.tenorDays,
      enforceableAfter: loan.enforceableAfter === null ? null : iso(loan.enforceableAfter),
      claimExpiresAt: isoOfBlockTime(claim?.expiresAt ?? 0n),
      state,
      claimState: claimState(claim, now),
    };
  }

  /** Loans that were made: a loan still on its way through the saga is not in the book yet. */
  const BOOKED = ["active", "repaid", "enforced"] as const;

  async function exporters(): Promise<Map<string, string | null>> {
    const rows = await db.select({ requestId: inbox.requestId, exporter: inbox.exporter }).from(inbox);
    return new Map(rows.map((row) => [row.requestId, row.exporter]));
  }

  app.get(
    "/portfolio",
    {
      config: officer,
      schema: { tags: ["Loans"], response: { 200: z.strictObject({ items: z.array(Loan) }) } },
    },
    async (_request, reply) => {
      const rows = await db
        .select()
        .from(loans)
        .where(inArray(loans.status, [...BOOKED]))
        .orderBy(asc(loans.createdAt));
      const allClaims = await db.select().from(claims);
      const names = await exporters();
      const now = await blockTime();
      const items: Loan[] = [];
      for (const loan of rows)
        items.push(
          await loanView(
            loan,
            allClaims.find((claim) => claim.loanId === loan.id),
            loan.financingRequestId === null ? null : (names.get(loan.financingRequestId) ?? null),
            now,
          ),
        );
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  async function findLoan(id: string): Promise<LoanRow> {
    const [loan] = await db.select().from(loans).where(eq(loans.id, id));
    if (loan === undefined || !(BOOKED as readonly string[]).includes(loan.status))
      throw notFound("No loan has this ID.");
    return loan;
  }

  async function enforcementOf(loanId: string) {
    const cancelTx = await latestTx(deps, { loanId }, ["cancel_for_enforce"]);
    const enforceTx = await latestTx(deps, { loanId }, ["enforce"]);
    if (cancelTx === null && enforceTx === null) return null;
    return { cancelTx: txView(deps, cancelTx), enforceTx: txView(deps, enforceTx) };
  }

  app.get(
    "/loans/:id",
    { config: officer, schema: { tags: ["Loans"], params: IdParams, response: { 200: LoanDetail } } },
    async (request, reply) => {
      const loan = await findLoan(request.params.id);
      const [claim] = await db.select().from(claims).where(eq(claims.loanId, loan.id));
      const [saga] = await db.select().from(sagas).where(eq(sagas.loanId, loan.id));
      const names = await exporters();
      const view = await loanView(
        loan,
        claim,
        loan.financingRequestId === null ? null : (names.get(loan.financingRequestId) ?? null),
        await blockTime(),
      );

      // The loan's story, from what the saga and the node recorded. Public transaction IDs only.
      type Entry = z.infer<typeof LoanEvent>;
      const timeline: Entry[] = [{ kind: "approved", at: loan.createdAt.toISOString(), tx: null }];
      if (saga !== undefined) {
        const events = await db
          .select()
          .from(sagaEvents)
          .where(eq(sagaEvents.sagaId, saga.id))
          .orderBy(asc(sagaEvents.id));
        for (const event of events) {
          const detail = event.detail as { claim?: string; pledge?: string; cardanoTx?: string };
          const at = event.at.toISOString();
          if (detail.claim === "registered" || detail.claim === "found_on_chain")
            timeline.push({ kind: "claim_registered", at, tx: null });
          if (detail.pledge === "confirmed") {
            const hash = hashOrNull(detail.cardanoTx);
            timeline.push({ kind: "pledged", at, tx: hash ? { chain: "cardano", hash } : null });
          }
        }
      }
      const txs = await db
        .select()
        .from(chainTxs)
        .where(eq(chainTxs.loanId, loan.id))
        .orderBy(asc(chainTxs.createdAt));
      const KINDS: Record<string, Entry["kind"] | undefined> = {
        list: "listed",
        cancel_listing: "listing_cancelled",
        cancel_for_enforce: "listing_cancelled",
        enforce: "enforced",
        release_pledge: "pledge_released",
        confirm_release: "title_released",
      };
      for (const tx of txs) {
        const kind = KINDS[tx.kind];
        if (kind && tx.status === "confirmed")
          timeline.push({ kind, at: tx.updatedAt.toISOString(), tx: { chain: "cardano", hash: tx.txHash } });
      }
      if (loan.status === "repaid")
        timeline.push({ kind: "repaid", at: loan.updatedAt.toISOString(), tx: null });
      if (claim?.lastRenewedAt)
        timeline.push({ kind: "claim_renewed", at: claim.lastRenewedAt.toISOString(), tx: null });
      if (claim?.status === "released")
        timeline.push({ kind: "claim_released", at: loan.updatedAt.toISOString(), tx: null });

      // The chain's own time: what decides whether a pledge can be enforced, never a clock.
      let chainTime: string | null = null;
      try {
        if (deps.saga.cardano)
          chainTime = iso(slotToPosixMs(await chain.tipSlot(), deps.saga.cardano.slotConfig));
      } catch {
        chainTime = null;
      }
      void reply.header("cache-control", "no-store");
      return {
        loan: view,
        sagaId: saga?.id ?? null,
        timeline,
        chainTime,
        enforcement: await enforcementOf(loan.id),
      };
    },
  );

  // Taking the title on default. There is no way round the date: not in demo mode, not for an
  // approver, not by a setting. The chain's tip must have reached `enforceable_after`, and the
  // validator checks the same again.
  app.post(
    "/loans/:id/enforce",
    { config: approver, schema: { tags: ["Loans"], params: IdParams, response: { 200: Enforcement } } },
    async (request, reply) => {
      const loan = await findLoan(request.params.id);
      if (loan.status !== "active" || loan.collateralMethod !== "claim_and_pledge" || loan.titleId === null)
        throw conflict("Only an active loan with a pledged title can be enforced.");
      if (loan.enforceableAfter === null || deps.saga.cardano === null)
        throw conflict("This loan has no pledge to enforce.");

      const tipMs = slotToPosixMs(await chain.tipSlot(), deps.saga.cardano.slotConfig);
      if (tipMs < loan.enforceableAfter)
        throw conflict(
          "The pledge cannot be enforced yet: the chain has not reached the date it was agreed for.",
        );

      const by = request.session?.officer.id ?? "officer";
      const moving = (await enforcementOf(loan.id)) ?? { cancelTx: null, enforceTx: null };
      const busy = [moving.cancelTx, moving.enforceTx].some(
        (tx) => tx?.status === "signed" || tx?.status === "submitted",
      );
      if (!busy && moving.enforceTx?.status !== "confirmed") {
        const { key } = await pledgeOf(deps, loan.id);
        const title = await chain.titleByToken(loan.titleId);
        const pledge = title ? pledgeOn(title.datum.status) : null;
        if (title === null || key === null || pledge?.lender !== key.keyHash)
          throw conflict("The title is not pledged to this loan on the chain.");
        try {
          if (title.datum.status.kind === "Listed") {
            // An open listing is cancelled first; the Enforce follows when that is confirmed.
            const rows = await db.select().from(listings).where(eq(listings.loanId, loan.id));
            const open = rows.find((row) => row.state !== "cancelled" && row.state !== "released");
            if (open === undefined)
              throw conflict("The title is listed, and this node does not know the listing.");
            const tx = await startCancel(deps, open, "cancel_for_enforce", by);
            request.auditTx = tx.txHash;
          } else {
            const tx = await startEnforce(deps, loan.id, loan.titleId, by);
            request.auditTx = tx.txHash;
          }
        } catch (error) {
          // A transaction the policy refused was not signed; the officer is told why.
          if (error instanceof PolicyRefused)
            throw conflict(
              `The transaction the platform built was refused and was not signed: ${error.reasons.join(", ")}.`,
            );
          if (error instanceof ActionConflict)
            throw conflict("The title cannot be taken as things stand on the chain.");
          if (error instanceof PlatformProblem) throw conflict("The platform refused the request.");
          throw error;
        }
      }
      void reply.header("cache-control", "no-store");
      return (await enforcementOf(loan.id)) ?? { cancelTx: null, enforceTx: null };
    },
  );

  // Early repayment: the exporter repaid outside the chain, and the bank gives the pledge up. The
  // platform builds the ReleasePledge; this node checks it and signs with the loan's one-time key.
  // When it is confirmed the loan is repaid and its claim is released through the guard. There is
  // no way round the check: not in demo mode, not for an approver, not by a setting.
  app.post(
    "/loans/:id/release-pledge",
    { config: approver, schema: { tags: ["Loans"], params: IdParams, response: { 200: PledgeRelease } } },
    async (request, reply) => {
      const loan = await findLoan(request.params.id);
      if (loan.collateralMethod !== "claim_and_pledge" || loan.titleId === null)
        throw conflict("This loan has no pledge to release.");
      const by = request.session?.officer.id ?? "officer";
      const moving = await latestTx(deps, { loanId: loan.id }, ["release_pledge"]);
      // Asked again while it is on its way, or after it landed: the same answer, nothing new signed.
      if (moving === null || moving.status === "expired") {
        if (loan.status !== "active") throw conflict("Only an active loan's pledge can be released.");
        if (deps.saga.cardano === null) throw conflict("This loan has no pledge to release.");
        const { key } = await pledgeOf(deps, loan.id);
        const title = await chain.titleByToken(loan.titleId);
        if (title?.datum.status.kind === "Listed")
          throw conflict("The title is listed: cancel the listing first, then release the pledge.");
        const pledge = title ? pledgeOn(title.datum.status) : null;
        if (title === null || key === null || pledge?.lender !== key.keyHash)
          throw conflict("The title is not pledged to this loan on the chain.");
        try {
          const tx = await startReleasePledge(deps, loan.id, loan.titleId, by);
          request.auditTx = tx.txHash;
        } catch (error) {
          // A transaction the policy refused was not signed; the officer is told why.
          if (error instanceof PolicyRefused)
            throw conflict(
              `The transaction the platform built was refused and was not signed: ${error.reasons.join(", ")}.`,
            );
          if (error instanceof ActionConflict)
            throw conflict("The pledge cannot be released as things stand on the chain.");
          if (error instanceof PlatformProblem) throw conflict("The platform refused the request.");
          throw error;
        }
      }
      void reply.header("cache-control", "no-store");
      return { releaseTx: txView(deps, await latestTx(deps, { loanId: loan.id }, ["release_pledge"])) };
    },
  );

  app.get(
    "/claims",
    {
      config: officer,
      schema: { tags: ["Claims"], response: { 200: z.strictObject({ items: z.array(Claim) }) } },
    },
    async (_request, reply) => {
      const rows = await db.select().from(claims).orderBy(asc(claims.createdAt));
      const allLoans = await db.select().from(loans);
      const names = await exporters();
      const now = await blockTime();
      const items: z.infer<typeof Claim>[] = [];
      for (const claim of rows) {
        // A claim that never reached the registry is not a claim to show.
        if (claim.registeredAt === null) continue;
        const loan = allLoans.find((row) => row.id === claim.loanId);
        const { key } = await pledgeOf(deps, claim.loanId);
        const title = await titleNow(loan?.titleId ?? null, key?.keyHash ?? null);
        items.push({
          id: claim.id,
          loanId: claim.loanId,
          exporter: loan?.financingRequestId ? (names.get(loan.financingRequestId) ?? null) : null,
          titleId: loan?.titleId ?? null,
          state: claimState(claim, now),
          registeredAt: isoOfBlockTime(claim.registeredAt),
          expiresAt: isoOfBlockTime(claim.expiresAt),
          lifetimeCapAt: isoOfBlockTime(claim.capAt ?? claim.registeredAt + 31_536_000n),
          pledgeHeld: title?.held ?? false,
          lastRenewedAt: claim.lastRenewedAt?.toISOString() ?? null,
        });
      }
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  // An approver moves a claim's expiry by hand (#27); the reconciliation job does the same on
  // its own when a claim comes close to its expiry. What the registry shows and its own block
  // time decide what is possible, never this database or a clock.
  app.post(
    "/claims/:id/renew",
    {
      config: approver,
      schema: {
        tags: ["Claims"],
        params: IdParams,
        body: z.strictObject({ expiresAt: Time }),
        response: { 200: z.strictObject({ txHash: Hash, expiresAt: Time }) },
      },
    },
    async (request, reply) => {
      const [claim] = await db.select().from(claims).where(eq(claims.id, request.params.id));
      if (claim === undefined || claim.registeredAt === null) throw notFound("No claim has this ID.");
      if (claim.status === "released") throw conflict("This claim has been released.");
      const [loan] = await db.select().from(loans).where(eq(loans.id, claim.loanId));
      // A claim nothing needs any more blocks the shipment for every other bank: it is given up.
      if (loan === undefined || !["approved", "active", "enforced"].includes(loan.status))
        throw conflict("The loan of this claim is closed. Release the claim instead of renewing it.");

      const { reader } = deps.saga.midnight;
      let onChain, now, life;
      try {
        onChain = await reader.readClaim(claim.key);
        now = await reader.latestBlockTime();
        life = await deps.saga.midnight.maxClaimLife();
      } catch (error) {
        throw dependencyUnavailable("The registry cannot be read at the moment. Nothing was changed.", error);
      }
      if (onChain === null || now >= onChain.expiresAt)
        throw conflict("This claim has expired in the registry. An expired claim cannot be renewed.");

      const cap = onChain.registeredAt + life;
      const asked = BigInt(Math.ceil(Date.parse(request.body.expiresAt) / 1000));
      if (asked > cap)
        throw conflict(`A claim lives one year at most: choose ${isoOfBlockTime(cap)} or earlier.`);
      // Whole weeks, so that the expiry does not show the tenor; only the cap falls between weeks.
      const rounded = roundUpToWeekSeconds(asked);
      const newExpiresAt = rounded > cap ? cap : rounded;
      if (newExpiresAt <= onChain.expiresAt)
        throw conflict(`Choose a date after the present expiry, ${isoOfBlockTime(onChain.expiresAt)}.`);

      let tx;
      try {
        tx = await renewLoanClaim(
          deps,
          deps.reconcile?.renewClaim,
          claim,
          newExpiresAt,
          request.session?.officer.id ?? "system",
        );
      } catch (error) {
        if (error instanceof ClaimExpired)
          throw conflict("This claim has expired in the registry. An expired claim cannot be renewed.");
        if (error instanceof ExpiryBeyondCap) throw conflict("A claim lives one year at most.");
        if (error instanceof MidnightNotReady)
          throw dependencyUnavailable("The bank's Midnight wallet is still syncing. Try again shortly.");
        if (error instanceof ActionConflict)
          throw dependencyUnavailable("This node cannot renew claims as it is set up.");
        if (error instanceof MidnightError)
          throw dependencyUnavailable(
            "The registry did not confirm the renewal. Look at the claim again in a minute before trying once more.",
            error,
          );
        throw error;
      }
      request.auditTx = tx.txId;
      void reply.header("cache-control", "no-store");
      // The console links a 64-character hash; a network whose IDs differ gets zeros, never a wrong link.
      return { txHash: hashOrNull(tx.txHash) ?? "0".repeat(64), expiresAt: isoOfBlockTime(newExpiresAt) };
    },
  );

  // Through the release guard, always: it refuses while the title is still pledged to the loan's key.
  app.post(
    "/claims/:id/release",
    {
      config: approver,
      schema: { tags: ["Claims"], params: IdParams, response: { 200: z.strictObject({ txHash: Hash }) } },
    },
    async (request, reply) => {
      const [claim] = await db.select().from(claims).where(eq(claims.id, request.params.id));
      if (claim === undefined || claim.registeredAt === null) throw notFound("No claim has this ID.");
      if (claim.status === "released") throw conflict("This claim has already been released.");
      let tx;
      try {
        tx = await releaseLoanClaim(deps, claim.loanId);
      } catch (error) {
        if (error instanceof ReleaseRefused)
          throw conflict(
            error.code === "still_pledged" || error.code === "pledge_landed"
              ? "The title is still pledged to this loan. Release or enforce the pledge first."
              : "A pledge transaction of this loan can still reach the chain. Try again later.",
          );
        throw error;
      }
      if (tx === null) throw conflict("This claim has already been released.");
      // A claim-only loan is closed by giving up its claim; a pledged one was closed before.
      const [loan] = await db.select().from(loans).where(eq(loans.id, claim.loanId));
      if (loan?.status === "active" && loan.collateralMethod === "claim_only")
        await db
          .update(loans)
          .set({ status: "repaid", outstanding: "0.00", updatedAt: new Date(deps.saga.clock()) })
          .where(eq(loans.id, loan.id));
      request.auditTx = tx.txId;
      void reply.header("cache-control", "no-store");
      // The console links a 64-character hash; a network whose IDs differ gets zeros, never a wrong link.
      return { txHash: hashOrNull(tx.txHash) ?? "0".repeat(64) };
    },
  );

  // Is this shipment financed? The bill number comes in the body, never in an address, and is
  // neither stored nor logged.
  app.post(
    "/shipments/check",
    { config: officer, schema: { tags: ["Claims"], body: ShipmentQuery, response: { 200: ShipmentCheck } } },
    async (request, reply) => {
      const { carrierCode } = request.body;
      let blNumber: string;
      try {
        blNumber = normaliseBlNumber(request.body.blNumber);
      } catch {
        throw conflict("That is not a bill of lading number.");
      }

      let carrierRegistered: boolean;
      try {
        carrierRegistered = (await chain.registry()).datum.carriers.some(
          (carrier) => carrier.code === carrierCode,
        );
      } catch {
        carrierRegistered = false;
      }
      let title: z.infer<typeof ShipmentCheck>["title"] = null;
      if (carrierRegistered) {
        try {
          const titleId = await deps.platform.blLookup({ carrierCode, blNumber });
          const found =
            titleId !== null && /^[0-9a-f]{64}$/.test(titleId) ? await chain.titleByToken(titleId) : null;
          if (titleId !== null && found !== null)
            title = { titleId, state: titleStateOf(found.datum.status) };
        } catch {
          title = null;
        }
      }
      void reply.header("cache-control", "no-store");
      return {
        carrierRegistered,
        // With no such carrier in the registry there is no key to look up.
        registry: carrierRegistered
          ? await registryResult(deps.saga, carrierCode, blNumber)
          : { result: "unknown" as const, checkedAt: iso(deps.saga.clock()) },
        title,
      };
    },
  );

  done();
}
