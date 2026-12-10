/*
 * API keys of an organisation (DESIGN §8.1, §8.3).
 *
 *   GET  /v1/api-keys               the keys: name, first 12 characters, scopes, last use. Never a key
 *   POST /v1/api-keys               makes a key and returns it ONCE; only its SHA-256 is stored
 *   POST /v1/api-keys/{id}/revoke   ends a key; it then gets the same 401 as an unknown key
 *
 * An organisation admin manages the keys of their own organisation; the platform admin manages any
 * organisation's (`organisationId`). Keys exist for carriers and banks, whose systems call the API:
 * a carrier's key has the role `carrier`, a bank's the role `bank_node`, and a key's scopes can
 * only be ones that role has. Test networks only: every key starts `cs_test_`.
 */
import type { FastifyRequest } from "fastify";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, asc, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { newApiKey, type ApiKeyRole } from "../../auth/api-keys.js";
import { audit } from "../../auth/audit.js";
import { callerOf } from "../../auth/principal.js";
import { decide, KEY_SCOPES } from "../../auth/rbac.js";
import { databaseErrorCode } from "../../db/cli.js";
import { apiKeys, organisations } from "../../db/schema.js";
import { conflict, forbidden, notFound, problemResponses, validationError } from "../../errors.js";

const ApiKey = z.strictObject({
  id: z.uuid(),
  name: z.string(),
  /** The first 12 characters of the key: enough to tell keys apart, not enough to use one. */
  prefix: z.string(),
  role: z.enum(["bank_node", "carrier"]),
  scopes: z.array(z.string()),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});

const ApiKeys = z.array(ApiKey).describe("The organisation's keys. A key itself is never listed.");
const CreatedApiKey = ApiKey.extend({ key: z.string() }).describe(
  "The new key. `key` is shown this once and cannot be read again.",
);

const NewApiKey = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(z.string().max(64)).min(1).max(20),
  expiresAt: z.iso
    .datetime()
    .optional()
    .describe("When the key stops working. Left out, it does not expire."),
  organisationId: z.uuid().optional().describe("Platform admin only: another organisation."),
  // There is no other environment: this API runs on test networks and never makes a cs_live_ key.
  environment: z.literal("test").optional(),
});

const OrganisationQuery = z.strictObject({
  organisationId: z.uuid().optional().describe("Platform admin only: another organisation."),
});

const KEY_ROLE_BY_KIND: Partial<Record<(typeof organisations.$inferSelect)["kind"], ApiKeyRole>> = {
  carrier: "carrier",
  bank: "bank_node",
};

const SECURITY = [{ session: [] }];

type Row = typeof apiKeys.$inferSelect;
const iso = (date: Date | null) => (date === null ? null : date.toISOString());
const present = (row: Row) => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  role: row.role,
  scopes: row.scopes,
  createdAt: row.createdAt.toISOString(),
  lastUsedAt: iso(row.lastUsedAt),
  expiresAt: iso(row.expiresAt),
  revokedAt: iso(row.revokedAt),
});

export const apiKeyRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;

  /**
   * The organisation a request is about: the caller's own, or, for the platform admin only, the
   * one it names. Naming another organisation without that right is refused and recorded.
   */
  async function organisationFor(request: FastifyRequest, named: string | undefined): Promise<string> {
    const principal = request.principal;
    if (principal.kind !== "user") throw forbidden();
    if (named === undefined || named === principal.organisationId) return principal.organisationId;
    if (!decide(callerOf(principal), "api-key:manage").allowed) {
      await audit(request, "access.denied", { type: "organisation", id: named }, "denied", {
        permission: "api-key:manage",
        reason: "role",
      });
      throw forbidden("Only the platform admin manages another organisation's keys.");
    }
    return named;
  }

  app.get(
    "/api-keys",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["API keys"],
        summary: "The organisation's API keys: prefixes, scopes and last use. Never a key itself.",
        security: SECURITY,
        querystring: OrganisationQuery,
        response: { 200: ApiKeys, ...problemResponses(400, 401, 403) },
      },
    },
    async (request, reply) => {
      const organisationId = await organisationFor(request, request.query.organisationId);
      const rows = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.organisationId, organisationId))
        .orderBy(asc(apiKeys.createdAt), asc(apiKeys.id));
      void reply.header("cache-control", "no-store");
      return rows.map(present);
    },
  );

  app.post(
    "/api-keys",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["API keys"],
        summary: "Make an API key. The key is in the answer once; only its SHA-256 is stored.",
        security: SECURITY,
        body: NewApiKey,
        response: { 201: CreatedApiKey, ...problemResponses(400, 401, 403, 409) },
      },
    },
    async (request, reply) => {
      const organisationId = await organisationFor(request, request.body.organisationId);
      const [organisation] = await db
        .select({ kind: organisations.kind })
        .from(organisations)
        .where(eq(organisations.id, organisationId));
      if (organisation === undefined) throw notFound("No organisation has this ID.");
      const role = KEY_ROLE_BY_KIND[organisation.kind];
      if (role === undefined) throw forbidden("API keys are for carriers and banks.");

      const allowed: readonly string[] = KEY_SCOPES[role];
      const refused = request.body.scopes
        .map((scope, index) => ({ scope, index }))
        .filter(({ scope }) => !allowed.includes(scope));
      if (refused.length > 0)
        throw validationError(
          refused.map(({ index }) => ({
            path: `scopes.${index}`,
            message: `Not a scope a ${role} key can have.`,
          })),
        );
      const scopes = [...new Set(request.body.scopes)];
      const expiresAt = request.body.expiresAt === undefined ? null : new Date(request.body.expiresAt);
      if (expiresAt !== null && expiresAt.getTime() <= app.now().getTime())
        throw validationError([{ path: "expiresAt", message: "Must be in the future." }]);

      const made = newApiKey(app.deps.random);
      let row: Row | undefined;
      try {
        [row] = await db
          .insert(apiKeys)
          .values({
            organisationId,
            name: request.body.name,
            prefix: made.prefix,
            keyHash: made.hash,
            role,
            scopes,
            expiresAt,
            createdBy: request.principal.kind === "user" ? request.principal.userId : null,
            createdAt: app.now(),
          })
          .returning();
      } catch (error) {
        if (databaseErrorCode(error) === "23505")
          throw conflict("This organisation already has a key with that name.");
        throw error;
      }
      if (row === undefined) throw new Error("the API key was not stored");

      await audit(request, "api-key.create", { type: "api_key", id: row.id }, "success", {
        name: row.name,
        role,
        scopes,
        organisationId,
      });
      void reply.code(201).header("cache-control", "no-store");
      // The only time the key leaves the API.
      return { ...present(row), key: made.key };
    },
  );

  app.post(
    "/api-keys/:id/revoke",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["API keys"],
        summary: "End an API key. It stops working at once and cannot be restored.",
        security: SECURITY,
        params: z.strictObject({ id: z.uuid() }),
        response: {
          204: z.undefined().describe("Revoked. No body."),
          ...problemResponses(400, 401, 403, 404),
        },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw forbidden();
      const anyOrganisation = decide(callerOf(principal), "api-key:manage").allowed;
      const [row] = await db
        .select({ id: apiKeys.id, organisationId: apiKeys.organisationId, name: apiKeys.name })
        .from(apiKeys)
        .where(eq(apiKeys.id, request.params.id));
      // Another organisation's key looks exactly like a key that does not exist.
      if (row === undefined || (!anyOrganisation && row.organisationId !== principal.organisationId))
        throw notFound("No API key has this ID.");

      await db
        .update(apiKeys)
        .set({ revokedAt: app.now() })
        .where(and(eq(apiKeys.id, row.id), isNull(apiKeys.revokedAt)));
      await audit(request, "api-key.revoke", { type: "api_key", id: row.id }, "success", {
        name: row.name,
        organisationId: row.organisationId,
      });
      return reply.code(204).send(undefined);
    },
  );
  done();
};
