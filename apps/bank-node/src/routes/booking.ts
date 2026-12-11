/*
 * The loan-booking API (#65; DESIGN §7.4 and §9): for the bank's own loan system, not for a
 * browser. The bank keeps its own intake, examination and collateral process; at booking, its
 * system asks this node whether a shipment is free, registers a claim-only loan, and closes it
 * when the loan is repaid, which gives the claim up.
 *
 * It has its own API key (`Authorization: Bearer ...`, from LOAN_SYSTEM_API_KEY_FILE) and no
 * session, so no CSRF token. Without the key file this API is not there at all. The amount,
 * the client and the tenor it is given stay in the bank. The check of a shipment reads Midnight
 * and asks the platform nothing; a booking asks the platform one thing, as every case does
 * (saga step 2): whether a title exists for the bill.
 */
import { BlNumber, normaliseBlNumber } from "@clearshade/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import { createRateLimiter } from "../auth/rate-limit.js";
import type { ConsoleDeps } from "../console/context.js";
import { isoOfBlockTime } from "../console/context.js";
import { registryResult } from "../console/due-diligence.js";
import { releaseLoanClaim } from "../console/flow.js";
import { claims, loans, sagas } from "../db/schema.js";
import { conflict, notFound, rateLimited, unauthenticated } from "../http/errors.js";
import { sameSecret } from "../http/guard.js";
import { ReleaseRefused } from "../policy/release-guard.js";
import { loanSystemRequestId, openCase } from "../saga/steps/01-intake.js";
import { ApprovalRefused, approveLoan } from "../saga/steps/04-approval.js";
import type { SagaData } from "../saga/types.js";

const Reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const CarrierCode = z.string().regex(/^[A-Za-z0-9]{2,10}$/);
const Time = z.iso.datetime({ offset: true });

const Shipment = z.strictObject({ carrierCode: CarrierCode, blNumber: BlNumber });
const Booking = z.strictObject({
  /** The loan system's own reference. The same reference always names the same loan. */
  reference: Reference,
  carrierCode: CarrierCode,
  blNumber: BlNumber,
  client: z.string().trim().min(1).max(120).optional(),
  amount: z.string().regex(/^[1-9]\d{0,11}(\.\d{2})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  tenorDays: z.number().int().min(1).max(365),
});
const BookingStatus = z.strictObject({
  reference: Reference,
  /** registering: the claim is on its way. booked: registered and disbursed. refused: not lent. closed: repaid. */
  status: z.enum(["registering", "booked", "refused", "closed", "needs_attention"]),
  /** Why a refused booking was refused: a code, and never a bank's name. */
  reason: z.string().nullable(),
  claimExpiresAt: Time.nullable(),
});

export function bookingRoutes(
  instance: FastifyInstance,
  options: { console: ConsoleDeps; key: string },
  done: () => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const deps = options.console;
  const { db } = deps.saga;
  const config = { access: "loan_system" } as const;
  const attempts = createRateLimiter({ limit: 600, windowMs: 60_000, now: deps.saga.clock });
  const failures = createRateLimiter({ limit: 10, windowMs: 60_000, now: deps.saga.clock });

  // Before the body is read: is this the bank's own loan system?
  const refusal = (request: FastifyRequest): Error | undefined => {
    const limit = attempts.take(request.ip);
    if (!limit.allowed) return rateLimited(limit.retryAfterSeconds);
    const header = request.headers.authorization;
    const given = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (!sameSecret(given, options.key)) {
      const failed = failures.take(request.ip);
      if (!failed.allowed) return rateLimited(failed.retryAfterSeconds);
      return unauthenticated("The loan system's API key is missing or wrong.");
    }
    request.actor = "loan-system";
    return undefined;
  };
  app.addHook("onRequest", (request, _reply, next) => {
    next(refusal(request));
  });

  async function statusOf(reference: string): Promise<z.infer<typeof BookingStatus> | null> {
    const [saga] = await db
      .select()
      .from(sagas)
      .where(eq(sagas.financingRequestId, loanSystemRequestId(reference)));
    if (saga === undefined) return null;
    const data = saga.data as SagaData;
    const [loan] = saga.loanId ? await db.select().from(loans).where(eq(loans.id, saga.loanId)) : [];
    const [claim] = saga.loanId ? await db.select().from(claims).where(eq(claims.loanId, saga.loanId)) : [];
    const status =
      loan?.status === "repaid"
        ? "closed"
        : saga.state === "completed"
          ? "booked"
          : saga.state === "refused" || saga.state === "compensated"
            ? "refused"
            : saga.state === "alert"
              ? "needs_attention"
              : "registering";
    return {
      reference,
      status,
      reason: status === "refused" ? (data.refusal?.code ?? "refused") : null,
      claimExpiresAt: claim ? isoOfBlockTime(claim.expiresAt) : null,
    };
  }

  // Is the shipment free? Reads Midnight; registers nothing, sends nothing.
  app.post(
    "/booking/shipments/check",
    {
      config,
      schema: {
        tags: ["Loan booking"],
        body: Shipment,
        response: {
          200: z.strictObject({ result: z.enum(["free", "already_financed", "unknown"]), checkedAt: Time }),
        },
      },
    },
    async (request, reply) => {
      void reply.header("cache-control", "no-store");
      return registryResult(
        deps.saga,
        request.body.carrierCode.toUpperCase(),
        normaliseBlNumber(request.body.blNumber),
      );
    },
  );

  // Books a claim-only loan: the case is opened, checked against the registry, and approved as
  // the loan system decided it. The claim and the disbursement follow in the saga.
  app.post(
    "/booking/loans",
    {
      config,
      schema: { tags: ["Loan booking"], body: Booking, response: { 200: BookingStatus, 201: BookingStatus } },
    },
    async (request, reply) => {
      const { body } = request;
      request.auditSubject = body.reference;
      void reply.header("cache-control", "no-store");

      const opened = await db.transaction((tx) =>
        openCase(tx, deps.saga, {
          source: "loan_system",
          case: {
            reference: body.reference,
            carrierCode: body.carrierCode,
            blNumber: body.blNumber,
            ...(body.client ? { client: body.client } : {}),
          },
        }),
      );
      // The same reference again is the same booking: nothing new is opened or approved.
      if (!opened.created) {
        const existing = await statusOf(body.reference);
        if (existing === null) throw notFound("No booking has this reference.");
        return existing;
      }

      // Steps 2 and 3 now, so that the answer says whether the shipment was free.
      const checked = await deps.runner.runSaga(opened.sagaId, 4);
      if (checked?.state === "awaiting_approval") {
        try {
          await approveLoan(
            deps.saga,
            opened.sagaId,
            {
              amount: body.amount,
              currency: body.currency,
              tenorDays: body.tenorDays,
              collateralMethod: "claim_only",
              clientRef: body.reference,
            },
            "loan-system",
          );
        } catch (error) {
          if (error instanceof ApprovalRefused)
            throw conflict("The loan cannot be booked: its tenor does not fit the registry's limit.");
          throw error;
        }
      }
      const status = await statusOf(body.reference);
      if (status === null) throw notFound("No booking has this reference.");
      if (status.status === "refused")
        throw conflict(
          status.reason === "already_financed"
            ? "Already financed by a member bank"
            : "The loan was not booked.",
        );
      return reply.code(201).send(status);
    },
  );

  app.get(
    "/booking/loans/:reference",
    {
      config,
      schema: {
        tags: ["Loan booking"],
        params: z.strictObject({ reference: Reference }),
        response: { 200: BookingStatus },
      },
    },
    async (request, reply) => {
      const status = await statusOf(request.params.reference);
      if (status === null) throw notFound("No booking has this reference.");
      void reply.header("cache-control", "no-store");
      return status;
    },
  );

  // The loan is repaid in the bank's own system: the claim is given up, through the guard.
  app.post(
    "/booking/loans/:reference/close",
    {
      config,
      schema: {
        tags: ["Loan booking"],
        params: z.strictObject({ reference: Reference }),
        response: { 200: BookingStatus },
      },
    },
    async (request, reply) => {
      const { reference } = request.params;
      request.auditSubject = reference;
      const [saga] = await db
        .select()
        .from(sagas)
        .where(eq(sagas.financingRequestId, loanSystemRequestId(reference)));
      if (saga === undefined) throw notFound("No booking has this reference.");
      if (saga.state !== "completed" || saga.loanId === null)
        throw conflict("Only a booked loan can be closed.");
      try {
        await releaseLoanClaim(deps, saga.loanId);
      } catch (error) {
        if (error instanceof ReleaseRefused) throw conflict("The claim cannot be released yet.");
        throw error;
      }
      await db
        .update(loans)
        .set({ status: "repaid", outstanding: "0.00", updatedAt: new Date(deps.saga.clock()) })
        .where(eq(loans.id, saga.loanId));
      const status = await statusOf(reference);
      if (status === null) throw notFound("No booking has this reference.");
      void reply.header("cache-control", "no-store");
      return status;
    },
  );

  done();
}
