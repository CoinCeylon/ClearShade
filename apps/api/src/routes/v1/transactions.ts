/*
 * Transactions the platform built (issue #32; DESIGN §8.2).
 *
 *   GET  /v1/transactions/{id}             status, who has signed, the hash: for the progress view
 *   POST /v1/transactions/{id}/witnesses   an outside signer adds its witness
 *
 * A caller never sends a transaction. It sends a witness set (what a wallet or a bank's node
 * returns from a partial signature), and the platform accepts a witness only if it is a real
 * signature over the stored transaction's ID, by a key that is expected from outside, from the
 * organisation that key belongs to. A custody key's or the fee sponsor's witness sent from outside
 * is refused like any other key that is not expected (422), and nothing stored changes.
 *
 * Who may see a transaction: the organisation that asked for it and the organisations that sign
 * it. The answer names no organisation: who asked for a Pledge is the lender.
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { organisationOfKeyHash } from "../../custody/index.js";
import { dependencyUnavailable, notFound, ProblemError, problemResponses } from "../../errors.js";
import {
  addExternalWitness,
  findTransaction,
  presentTransaction,
  signersOfRow,
  TransactionError,
  type TransactionRow,
} from "../../transactions/service.js";
import { TRANSACTION_STATUSES } from "../../transactions/state.js";

const hexText = z.string().regex(/^(?:[0-9a-f]{2})+$/);

export const PendingTransaction = z
  .strictObject({
    id: z.uuid(),
    purpose: z.string(),
    status: z.enum(TRANSACTION_STATUSES),
    txHash: z.string().optional(),
    titleId: z.string().optional(),
    cbor: hexText.optional().describe("The unsigned transaction, while it can still be signed."),
    requiredSigners: z.array(z.strictObject({ role: z.string(), signed: z.boolean() })),
    validTo: z.iso.datetime().optional().describe("When the validity window ends. It is never extended."),
    error: z
      .strictObject({ title: z.string(), detail: z.string().optional(), nodeMessage: z.string().optional() })
      .optional(),
  })
  .describe("A transaction the platform built, as one of its parties sees it.");

const WitnessBody = z
  .union([
    z.strictObject({
      witness: hexText.max(8192).describe("A witness set with key witnesses only, CBOR in hexadecimal."),
    }),
    z.strictObject({
      witnessSet: hexText.max(8192).describe("The same, under the name a CIP-30 wallet uses."),
    }),
  ])
  .describe("What a wallet or a bank's node returns from a partial signature.");

const IdParams = z.strictObject({ id: z.uuid() });

export const transactionRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const actions = () => {
    const configured = app.deps.titleActions;
    if (configured === undefined)
      throw dependencyUnavailable("The chain provider, the fee sponsor or custody is not configured.");
    return configured;
  };

  /** Whether the organisation asked for the transaction or signs it. */
  async function isParty(row: TransactionRow, organisationId: string): Promise<boolean> {
    if (row.createdByOrg === organisationId) return true;
    for (const signer of signersOfRow(row)) {
      if (signer.organisationId === organisationId) return true;
      if (signer.source === "custody" && (await organisationOfKeyHash(db, signer.keyHash)) === organisationId)
        return true;
    }
    return false;
  }

  app.get(
    "/transactions/:id",
    {
      config: { permission: "tx:read" },
      schema: {
        tags: ["Transactions"],
        summary: "A transaction's status, its signers by role, and its hash.",
        security: [{ session: [] }, { apiKey: [] }],
        params: IdParams,
        response: { 200: PendingTransaction, ...problemResponses(400, 401, 403, 404) },
      },
    },
    async (request) => {
      const principal = request.principal;
      const row = await findTransaction(db, request.params.id);
      if (row === undefined || principal.kind === "public" || !(await isParty(row, principal.organisationId)))
        throw notFound("No transaction has this ID.");
      return presentTransaction(row, (slot) => app.deps.titleActions?.slotToDate(slot));
    },
  );

  app.post(
    "/transactions/:id/witnesses",
    {
      config: { permission: "tx:witness", idempotent: true },
      schema: {
        tags: ["Transactions"],
        summary: "Add an outside signer's witness to a transaction the platform built.",
        security: [{ session: [] }, { apiKey: [] }],
        params: IdParams,
        body: WitnessBody,
        response: { 200: PendingTransaction, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind === "public") throw notFound("No transaction has this ID.");
      const titleActions = actions();
      const body = request.body;
      const target = { type: "transaction", id: request.params.id };
      try {
        const row = await addExternalWitness(titleActions.transactions, {
          transactionId: request.params.id,
          witnessSet: "witness" in body ? body.witness : body.witnessSet,
          callerOrganisationId: principal.organisationId,
          requestId: request.id,
        });
        await audit(request, "transaction.witness", target, "success", { status: row.status });
        return presentTransaction(row, titleActions.slotToDate);
      } catch (error) {
        if (!(error instanceof TransactionError)) throw error;
        if (error.code === "not-found") throw notFound("No transaction has this ID.");
        await audit(request, "transaction.witness", target, "denied", { reason: error.code });
        if (error.code === "not-signable") throw new ProblemError("transaction-not-signable");
        if (error.code === "expired") throw new ProblemError("transaction-expired");
        throw new ProblemError("invalid-witness");
      }
    },
  );
  done();
};
