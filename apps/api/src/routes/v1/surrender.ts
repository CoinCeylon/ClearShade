/*
 * Surrender (issue #43): the holder gives the title back, the carrier burns it.
 *
 *   POST /v1/titles/{id}/surrender               from the holder, with an empty body: asks the
 *                                                carrier. From the carrier, with `approve: true` and
 *                                                the request's ID: approves, and the Surrender is built.
 *   POST /v1/titles/{id}/surrender-transaction   the Surrender for a holder's own wallet to sign,
 *                                                once the carrier has approved.
 *
 * One address serves both halves, as DESIGN §8.2 and the portals have it. Which half a caller may
 * do is still the matrix's word: the holder's half needs `title:request-surrender`, the carrier's
 * `title:approve-surrender`. Both are a member's approval of a custody signature, so an API key can
 * do neither.
 */
import { Hex32, TitleId } from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { callerOf } from "../../auth/principal.js";
import { decide } from "../../auth/rbac.js";
import { dependencyUnavailable, ProblemError, problemResponses } from "../../errors.js";

const TitleParams = z.strictObject({ id: TitleId });
const SurrenderBody = z
  .union([
    z.strictObject({
      approve: z.literal(true),
      requestId: z.uuid().describe("The surrender request the carrier approves."),
    }),
    z.strictObject({}),
  ])
  .describe("Empty from the holder. From the carrier: the approval of one request.");
const Requested = z
  .strictObject({ requestId: z.uuid(), requestedAt: z.iso.datetime() })
  .describe("The carrier has been asked. Nothing is signed, and nothing has changed on Cardano.");
const Approved = z
  .strictObject({
    transactionId: z.uuid(),
    txHash: Hex32,
    holderSigns: z
      .enum(["custody", "wallet"])
      .describe("`wallet`: the holder keeps its own key, and signs this transaction itself."),
  })
  .describe("The Surrender was built. Custody has signed for every key it holds.");
const ForWallet = z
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
    "The Surrender for the holder's wallet. Its witness goes to POST /v1/transactions/{id}/witnesses.",
  );

export const surrenderRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const actions = () => {
    const configured = app.deps.titleActions;
    if (configured === undefined)
      throw dependencyUnavailable("The chain provider, the fee sponsor or custody is not configured.");
    return configured;
  };

  app.post(
    "/titles/:id/surrender",
    {
      config: { permission: "title:surrender", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Ask the carrier to take a title back (the holder), or approve that (the carrier).",
        description:
          "The holder's request builds nothing and signs nothing, so nothing runs out of time while the carrier decides. The carrier's approval builds the Surrender and opens both custody approvals then: the carrier's key signs for the member who approves, the holder's for the member who asked. A holder with its own wallet signs the transaction the answer names. The title must be Active: neither pledged nor listed.",
        security: [{ session: [] }],
        params: TitleParams,
        body: SurrenderBody,
        response: { 201: Requested, 202: Approved, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      // A member approves a custody signature. A key cannot.
      if (principal.kind !== "user") throw new ProblemError("forbidden");
      const titleActions = actions();
      const body = request.body;
      const target = { type: "title", id: request.params.id };
      const approving = "approve" in body;
      const permission = approving ? "title:approve-surrender" : "title:request-surrender";
      if (!decide(callerOf(principal), permission).allowed) {
        await audit(request, "access.denied", target, "denied", { permission, reason: "role" });
        throw new ProblemError("forbidden");
      }
      try {
        if (approving) {
          const { row, holderSigns } = await titleActions.approveSurrender({
            userId: principal.userId,
            organisationId: principal.organisationId,
            titleId: request.params.id,
            surrenderRequestId: body.requestId,
            requestId: request.id,
          });
          await audit(request, "title.approve-surrender", target, "success", { transactionId: row.id });
          return await reply.code(202).send({ transactionId: row.id, txHash: row.txHash ?? "", holderSigns });
        }
        const asked = await titleActions.requestSurrender({
          userId: principal.userId,
          organisationId: principal.organisationId,
          titleId: request.params.id,
        });
        await audit(request, "title.request-surrender", target, "success", { requestId: asked.requestId });
        return await reply
          .code(201)
          .send({ requestId: asked.requestId, requestedAt: asked.requestedAt.toISOString() });
      } catch (error) {
        if (error instanceof ProblemError)
          await audit(
            request,
            approving ? "title.approve-surrender" : "title.request-surrender",
            target,
            "denied",
            {
              reason: error.slug,
            },
          );
        throw error;
      }
    },
  );

  app.post(
    "/titles/:id/surrender-transaction",
    {
      config: { permission: "title:request-surrender", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "The Surrender for the holder's own wallet, once the carrier has approved.",
        description:
          "The fee sponsor pays, so nothing of the wallet is asked for. The answer is the transaction built at the approval while it can still be signed; after that a new one is built on the same approval. A transaction's validity is never extended.",
        security: [{ session: [] }],
        params: TitleParams,
        // No body is read: the portals send an empty object.
        response: { 201: ForWallet, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw new ProblemError("forbidden");
      const titleActions = actions();
      const row = await titleActions.surrenderForWallet({
        organisationId: principal.organisationId,
        titleId: request.params.id,
        requestId: request.id,
      });
      await audit(
        request,
        "title.surrender-transaction",
        { type: "title", id: request.params.id },
        "success",
        {
          transactionId: row.id,
        },
      );
      const validTo = row.validToSlot === null ? undefined : titleActions.slotToDate(row.validToSlot);
      return reply.code(201).send({
        transactionId: row.id,
        unsignedTx: row.cborUnsigned,
        txHash: row.txHash ?? "",
        validTo: (validTo ?? app.now()).toISOString(),
      });
    },
  );

  done();
};
