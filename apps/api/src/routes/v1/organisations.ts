/*
 * GET /v1/organisations: the organisations that can hold a title, for the pickers of the portals
 * (#43; the web app asks for it when a carrier names the exporter of a new title, and when a
 * holder names who a title goes to or is offered to).
 *
 *   GET /v1/organisations                 exporters and importers
 *   GET /v1/organisations?role=exporter   exporters only
 *   GET /v1/organisations?role=importer   importers only
 *
 * The answer is an ID and a name for each, and nothing else: no key, no address, no country, no
 * member. Banks, carriers and the consortium are never listed here: they do not hold titles.
 *
 * Who may ask: a signed-in carrier, exporter or importer. A bank's node has no use for it and is
 * refused, as is the public.
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { asc, inArray } from "drizzle-orm";
import { z } from "zod";

import { organisations } from "../../db/schema.js";
import { problemResponses } from "../../errors.js";

const Query = z.strictObject({
  role: z.enum(["exporter", "importer"]).optional().describe("Only organisations of this kind."),
});

const Organisations = z
  .array(z.strictObject({ id: z.uuid(), name: z.string() }))
  .describe("Organisations that can hold a title, by name.");

export const organisationRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  app.get(
    "/organisations",
    {
      config: { permission: "organisation:list" },
      schema: {
        tags: ["Titles"],
        summary: "The organisations that can hold a title: an ID and a name each.",
        security: [{ session: [] }],
        querystring: Query,
        response: { 200: Organisations, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      const kinds =
        request.query.role === undefined ? (["exporter", "importer"] as const) : [request.query.role];
      return db
        .select({ id: organisations.id, name: organisations.name })
        .from(organisations)
        .where(inArray(organisations.kind, [...kinds]))
        .orderBy(asc(organisations.name), asc(organisations.id));
    },
  );
  done();
};
