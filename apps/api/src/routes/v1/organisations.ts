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
import { asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { organisations } from "../../db/schema.js";
import { problemResponses } from "../../errors.js";
import { indexedRegistryBanks } from "../../titles/registry.js";

const Query = z.strictObject({
  role: z.enum(["exporter", "importer"]).optional().describe("Only organisations of this kind."),
});

const Organisations = z
  .array(z.strictObject({ id: z.uuid(), name: z.string() }))
  .describe("Organisations that can hold a title, by name.");

const BanksQuery = z.strictObject({
  purpose: z
    .enum(["financing", "settlement"])
    .optional()
    .describe("`settlement`: only banks that are in the Cardano registry now."),
});
const Banks = z
  .array(z.strictObject({ id: z.uuid(), name: z.string() }))
  .describe("Member banks, by name. No key and no address: an ID and a name each.");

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
  app.get(
    "/banks",
    {
      config: { permission: "organisation:list" },
      schema: {
        tags: ["Titles"],
        summary: "The member banks: all of them, or those that can confirm a payment.",
        description:
          "`purpose=financing`: every member bank. `purpose=settlement`: the banks whose key on record is a bank in the Cardano registry now, which is what a bank-confirmed sale needs of the buyer's bank.",
        security: [{ session: [] }],
        querystring: BanksQuery,
        response: { 200: Banks, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      const banks = await db
        .select({ id: organisations.id, name: organisations.name, key: organisations.registryKeyHash })
        .from(organisations)
        .where(eq(organisations.kind, "bank"))
        .orderBy(asc(organisations.name), asc(organisations.id));
      if (request.query.purpose !== "settlement") return banks.map(({ id, name }) => ({ id, name }));
      // The registry says which keys are banks: the indexed one, or the chain where nothing is indexed.
      let registered: string[];
      try {
        registered =
          (await app.deps.titleActions?.registryBankKeys()) ??
          (await indexedRegistryBanks(db, "preprod")) ??
          [];
      } catch {
        // The chain could not be read: no bank is offered rather than one that cannot be checked.
        registered = [];
      }
      return banks
        .filter((bank) => bank.key !== null && registered.includes(bank.key))
        .map(({ id, name }) => ({ id, name }));
    },
  );
  done();
};
