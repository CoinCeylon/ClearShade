/*
 * What a bank's node asks besides the Pledge (issue #32; DESIGN §8.2). The paths and bodies are the
 * ones the node's client sends (apps/bank-node/src/platform/client.ts).
 *
 *   GET  /v1/bl-lookup?carrierCode=&blNumber=      is there a title for this bill? Its ID, or null
 *   POST /v1/financing-requests/{id}/decline       the addressed bank declines, with a code only
 *
 * The lookup answers a member bank that already has the bill in hand whether a title exists for
 * it. It gives the title's ID and nothing else: no holder, no status, no salt.
 *
 * A decline carries a reason code and never words: the platform is not told why a bank said no.
 * Only the bank a request was addressed to can decline it; to any other caller it does not exist.
 */
import { BlNumber, InvalidBlNumber, normaliseBlNumber } from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { financingRequests, titles } from "../../db/schema.js";
import { appendEvent } from "../../events/append.js";
import { notFound, ProblemError, problemResponses, validationError } from "../../errors.js";

const LookupQuery = z.strictObject({
  carrierCode: z
    .string()
    .regex(/^[A-Z0-9]{2,10}$/)
    .describe("The carrier's code in the registry."),
  blNumber: BlNumber.describe("The bill of lading number, as printed."),
});

const LookupAnswer = z
  .strictObject({ titleId: z.string().nullable() })
  .describe("The ID of the title issued for this bill, or null when there is none.");

export const DECLINE_REASONS = ["already_financed", "declined", "unverified"] as const;

const DeclineBody = z.strictObject({
  reasonCode: z.enum(DECLINE_REASONS).describe("A code only. The platform is never told why in words."),
});

export const bankRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;

  app.get(
    "/bl-lookup",
    {
      config: { permission: "bl:lookup" },
      schema: {
        tags: ["Titles"],
        summary: "Whether a title exists for a carrier code and a bill number. Member bank nodes only.",
        security: [{ apiKey: [] }],
        querystring: LookupQuery,
        response: { 200: LookupAnswer, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      let normalised: string;
      try {
        normalised = normaliseBlNumber(request.query.blNumber);
      } catch (error) {
        if (!(error instanceof InvalidBlNumber)) throw error;
        throw validationError([{ path: "blNumber", message: "not a bill of lading number" }]);
      }
      const [title] = await db
        .select({ titleId: titles.titleId, status: titles.status })
        .from(titles)
        .where(
          and(eq(titles.carrierCode, request.query.carrierCode), eq(titles.blNumberNormalised, normalised)),
        );
      // A title that was never minted (its Issue is still on its way, or failed) is not a title yet.
      return { titleId: title === undefined || title.status === "issuing" ? null : title.titleId };
    },
  );

  app.post(
    "/financing-requests/:id/decline",
    {
      config: { permission: "financing:decline", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Decline a financing request, with a reason code only. The addressed bank's node only.",
        security: [{ apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        body: DeclineBody,
        response: {
          204: z.null().describe("The request is declined."),
          ...problemResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const target = { type: "financing_request", id: request.params.id };
      const outcome = await db.transaction(async (tx) => {
        const [found] = await tx
          .select()
          .from(financingRequests)
          .where(eq(financingRequests.id, request.params.id))
          .for("update");
        // Another bank's request, and no request: one answer.
        if (found === undefined || found.bankOrgId !== principal.organisationId) return "not-found" as const;
        if (found.status === "declined") return "done" as const;
        if (found.status !== "open") return "not-open" as const;
        await tx
          .update(financingRequests)
          .set({ status: "declined", updatedAt: app.now() })
          .where(eq(financingRequests.id, found.id));
        // The exporter learns that the bank said no, and the code. Not which bank it would ask next.
        await appendEvent(tx, {
          audienceOrgId: found.exporterOrgId,
          type: "financing_request.declined",
          titleId: found.titleId,
          subjectId: found.id,
          data: { financingRequestId: found.id, reasonCode: request.body.reasonCode },
        });
        return "declined" as const;
      });
      if (outcome === "not-found") {
        await audit(request, "financing-request.decline", target, "denied", { reason: "not-addressed" });
        throw notFound("No financing request has this ID.");
      }
      if (outcome === "not-open")
        throw new ProblemError("conflict", { detail: "The request is no longer open." });
      if (outcome === "declined")
        await audit(request, "financing-request.decline", target, "success", {
          reasonCode: request.body.reasonCode,
        });
      return reply.code(204).send(null);
    },
  );
  done();
};
