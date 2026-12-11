/*
 * What a lender's node asks for once it holds a pledge (issue #43, items 8 and 9).
 *
 *   POST /v1/titles/{id}/enforce-transactions          the Enforce, after `enforceable_after`
 *   POST /v1/titles/{id}/release-pledge-transactions   the ReleasePledge, on early repayment
 *
 * Both are for the bank whose node asked for the Pledge that is on the title now. The node checks
 * the transaction, signs with the loan's one-time key and sends the witness to
 * POST /v1/transactions/{id}/witnesses; the fee sponsor signs last. The answers are those of the
 * pledge endpoint. No amount is sent, stored or answered.
 */
import { KeyHash, TitleId } from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { dependencyUnavailable, ProblemError, problemResponses } from "../../errors.js";
import { presentTransaction, type TransactionRow } from "../../transactions/service.js";
import { PendingTransaction } from "./transactions.js";

const TitleParams = z.strictObject({ id: TitleId });
const EnforceBody = z
  .strictObject({
    newHolder: KeyHash.describe("The key that holds the title afterwards: one the lender controls."),
  })
  .describe("Who takes the title.");

export const pledgeRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const actions = () => {
    const configured = app.deps.titleActions;
    if (configured === undefined)
      throw dependencyUnavailable("The chain provider, the fee sponsor or custody is not configured.");
    return configured;
  };

  app.post(
    "/titles/:id/enforce-transactions",
    {
      config: { permission: "tx:build-enforce", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Build the Enforce for the lender's node to check and sign. The lending bank only.",
        description:
          "A listed title answers 409 `cancel-listing-first`. Before the pledge's `enforceable_after` the answer is 409 `not-yet-enforceable`, by the platform's clock and by Cardano's, and no setting changes that. The transaction is valid for ten minutes.",
        security: [{ apiKey: [] }],
        params: TitleParams,
        body: EnforceBody,
        response: { 201: PendingTransaction, ...problemResponses(400, 401, 403, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const titleActions = actions();
      const row = await recorded(request, "enforce-transaction.request", () =>
        titleActions.enforce({
          bankOrganisationId: principal.organisationId,
          titleId: request.params.id,
          newHolder: request.body.newHolder,
          requestId: request.id,
        }),
      );
      return reply.code(201).send(presentTransaction(row, titleActions.slotToDate));
    },
  );

  app.post(
    "/titles/:id/release-pledge-transactions",
    {
      config: { permission: "tx:build-release", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Build the ReleasePledge after an early repayment. The lending bank only.",
        description:
          "The title must be pledged on Cardano: a listed one answers 409 `cancel-listing-first`, an active one 409 `not-pledged`. Only the loan's one-time key and the fee sponsor sign; the holder does not. The transaction is valid for ten minutes.",
        security: [{ apiKey: [] }],
        params: TitleParams,
        // No body is read: the bank's node sends none, the portals send an empty object.
        response: { 201: PendingTransaction, ...problemResponses(400, 401, 403, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const titleActions = actions();
      const row = await recorded(request, "release-pledge-transaction.request", () =>
        titleActions.releasePledge({
          bankOrganisationId: principal.organisationId,
          titleId: request.params.id,
          requestId: request.id,
        }),
      );
      return reply.code(201).send(presentTransaction(row, titleActions.slotToDate));
    },
  );

  /** Every attempt is on record, and above all one for a pledge that is not this bank's. */
  async function recorded(
    request: Parameters<typeof audit>[0] & { params: { id: string } },
    action: string,
    work: () => Promise<TransactionRow>,
  ): Promise<TransactionRow> {
    const target = { type: "title", id: request.params.id };
    try {
      const row = await work();
      await audit(request, action, target, "success", { transactionId: row.id });
      return row;
    } catch (error) {
      await audit(request, action, target, error instanceof ProblemError ? "denied" : "error", {
        reason: error instanceof ProblemError ? error.slug : "error",
      });
      throw error;
    }
  }

  done();
};
