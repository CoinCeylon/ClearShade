/*
 * GET /v1/bl-lookup: is there a title for this carrier's bill? (issue #43, item 4; DESIGN §8.2)
 *
 * For member banks only: a bank that is offered a bill asks whether a title was issued for it. The
 * lookup is an oracle, so it is kept small:
 *
 *   - exact match only, after the same normalisation the carrier's number went through at issue
 *     ("cs-dol 000123" finds "CS-DOL-000123"). No prefix, no fuzzy match, no list;
 *   - the answer is the title's ID and nothing else of it: not its holder, not its status, not
 *     whether it is pledged, not who asked before;
 *   - one 404 for an unknown carrier and an unknown bill;
 *   - 30 calls a minute for each key;
 *   - every call is a row in `audit_log`: who asked, the carrier's code, the SHA-256 of the
 *     normalised bill number, and how many titles matched. Never the number itself.
 *
 * The bill number travels in the query string. The request log holds the route's pattern and no
 * query string (logging.ts), so it is not logged.
 */
import {
  BlLookupResponse,
  hex,
  InvalidBlNumber,
  normaliseBlNumber,
  normaliseCarrierCode,
  sha256,
  utf8,
} from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { createLimiter, LIMITS } from "../../auth/rate-limit.js";
import { titles } from "../../db/schema.js";
import { ProblemError, problemResponses, validationError } from "../../errors.js";

const Query = z.strictObject({
  carrierCode: z.string().min(1).max(32).describe("The carrier's registry code. Case does not matter."),
  blNumber: z
    .string()
    .min(1)
    .max(64)
    .describe("The bill of lading number, as printed. Spaces, hyphens and case do not matter."),
});

const Matches = BlLookupResponse.describe(
  "The titles issued for this bill: usually one. More than one means two titles exist for one bill.",
);

/** One answer, whether the carrier is unknown or the bill is. */
const notFound = () =>
  new ProblemError("bl-not-found", { detail: "No title is recorded for this carrier and bill number." });

export const blLookupRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const lookups = createLimiter(app, "bl-lookup", LIMITS.blLookupsPerKey);

  app.get(
    "/bl-lookup",
    {
      config: { permission: "bl:lookup" },
      // After the caller is known (plugins/auth.ts) and before the query is read: a call that is
      // refused for its form counts too.
      preValidation: async (request) => {
        const principal = request.principal;
        if (principal.kind === "api_key") await lookups.count(request, `key:${principal.apiKeyId}`);
      },
      schema: {
        tags: ["Financing"],
        summary: "Member banks: the title issued for a carrier's bill of lading, by exact number.",
        description:
          "Answers with the title's ID only. An unknown carrier and an unknown bill get the same 404. At most 30 calls a minute for each key.",
        security: [{ apiKey: [] }],
        querystring: Query,
        response: { 200: Matches, ...problemResponses(400, 401, 403, 404, 429) },
      },
    },
    async (request, reply) => {
      let carrierCode: string;
      let normalised: string;
      try {
        carrierCode = normaliseCarrierCode(request.query.carrierCode);
      } catch {
        throw validationError([{ path: "querystring.carrierCode", message: "Not a carrier code." }]);
      }
      try {
        normalised = normaliseBlNumber(request.query.blNumber);
      } catch (error) {
        if (!(error instanceof InvalidBlNumber)) throw error;
        // What is wrong with its form, never the number.
        throw validationError([{ path: "querystring.blNumber", message: "Not a bill of lading number." }]);
      }

      const matches = await db
        .select({ titleId: titles.titleId })
        .from(titles)
        .where(and(eq(titles.carrierCode, carrierCode), eq(titles.blNumberNormalised, normalised)))
        .orderBy(asc(titles.createdAt), asc(titles.titleId));

      await audit(request, "bl.lookup", { type: "bl_lookup" }, "success", {
        carrierCode,
        billHash: hex(sha256(utf8(normalised))),
        matches: matches.length,
      });
      void reply.header("cache-control", "no-store");
      if (matches.length === 0) throw notFound();
      return { matches };
    },
  );
  done();
};
