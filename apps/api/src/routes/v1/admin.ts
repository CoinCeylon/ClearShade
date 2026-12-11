/*
 * What the consortium admin reads (issue #57). The screens were built against a stand-in; these
 * are the same calls, answered from this database.
 *
 *   GET /v1/admin/members            banks in the Cardano registry, and carriers' member keys
 *   GET /v1/admin/midnight-members   refused: the leaves live on Midnight, not in this database
 *   GET /v1/admin/health             the same dependencies as /readyz, named for the console
 *   GET /v1/admin/audit-log          the append-only log, newest first, without its details
 *
 * The details of an audit row can name a title or a request. They are left out of the answer, and
 * the entry says so. A bill number is never selected.
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, desc, eq, gte, ilike, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { carrierMemberKeys } from "../../custody/index.js";
import { auditLog, organisations, users } from "../../db/schema.js";
import { problemResponses, ProblemError } from "../../errors.js";
import { READINESS_CHECKS, READINESS_TIMEOUT_MS, runCheck } from "../../plugins/health.js";

const KEY_HASH = z.string().regex(/^[0-9a-f]{56}$/);

const Members = z
  .strictObject({
    items: z.array(
      z.strictObject({
        keyHash: KEY_HASH,
        kind: z.enum(["carrier", "bank", "admin"]),
        name: z.string(),
      }),
    ),
  })
  .describe("Who the platform says holds a registry key. Cardano holds the key, never the name.");

const Health = z
  .strictObject({
    checkedAt: z.iso.datetime(),
    dependencies: z.array(
      z.strictObject({
        name: z.string(),
        state: z.enum(["ok", "degraded", "down"]),
        detail: z.string().max(300).optional(),
      }),
    ),
  })
  .describe("Whether the API's dependencies answered. No URL and no secret.");

const AuditEntry = z.strictObject({
  id: z.string(),
  at: z.iso.datetime(),
  actor: z.strictObject({ name: z.string(), organisation: z.string().optional() }),
  action: z.string(),
  target: z.string().max(200).optional(),
  redacted: z.array(z.string()).default([]),
});

const AuditPage = z
  .strictObject({ items: z.array(AuditEntry), nextCursor: z.string().nullable() })
  .describe("Audit entries, newest first. `details` is never included.");

const AuditQuery = z.strictObject({
  actor: z.string().max(200).optional(),
  organisation: z.string().max(200).optional(),
  action: z.string().max(80).optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  cursor: z
    .string()
    .regex(/^[0-9]{1,20}$/)
    .optional(),
});

const PAGE = 50;

export const adminRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;

  app.get(
    "/admin/members",
    {
      config: { permission: "member:manage" },
      schema: {
        tags: ["Admin"],
        summary: "Banks recorded in the registry, and the carriers' member keys.",
        description:
          "A bank is named when its registry key hash is stored. A carrier is named from its custody member key. Admin keys are not held here.",
        security: [{ session: [] }],
        response: { 200: Members, ...problemResponses(401, 403) },
      },
    },
    async (_request, reply) => {
      const banks = await db
        .select({ keyHash: organisations.registryKeyHash, name: organisations.name })
        .from(organisations)
        .where(sql`${organisations.registryKeyHash} IS NOT NULL`);
      const carriers = await carrierMemberKeys(db);
      const carrierIds = carriers.map((carrier) => carrier.organisationId);
      const carrierNames =
        carrierIds.length === 0
          ? []
          : await db
              .select({ id: organisations.id, name: organisations.name })
              .from(organisations)
              .where(inArray(organisations.id, carrierIds));
      const nameOf = new Map(carrierNames.map((row) => [row.id, row.name]));
      void reply.header("cache-control", "no-store");
      return {
        items: [
          ...banks.flatMap((bank) =>
            bank.keyHash === null ? [] : [{ keyHash: bank.keyHash, kind: "bank" as const, name: bank.name }],
          ),
          ...carriers.flatMap((carrier) => {
            const name = nameOf.get(carrier.organisationId);
            return name === undefined ? [] : [{ keyHash: carrier.keyHash, kind: "carrier" as const, name }];
          }),
        ],
      };
    },
  );

  app.get(
    "/admin/midnight-members",
    {
      config: { permission: "member:manage" },
      schema: {
        tags: ["Admin"],
        summary: "The financing registry's member leaves.",
        description:
          "The leaves are on Midnight. This API does not read them: inventing an empty list would say that no bank had been added. The consortium's own scripts read the contract.",
        security: [{ session: [] }],
        response: {
          200: z.strictObject({}).describe("Not returned. This route answers 503."),
          ...problemResponses(401, 403, 503),
        },
      },
    },
    () => {
      throw new ProblemError("dependency-unavailable", {
        detail:
          "Member leaves are on Midnight. This API does not read them, so it will not report that none were added.",
      });
    },
  );

  app.get(
    "/admin/health",
    {
      config: { permission: "member:manage" },
      schema: {
        tags: ["Admin"],
        summary: "Whether the database, Koios, the proof server and the Midnight indexer answered.",
        security: [{ session: [] }],
        response: { 200: Health, ...problemResponses(401, 403) },
      },
    },
    async (_request, reply) => {
      const timeout = app.deps.readinessTimeoutMs ?? READINESS_TIMEOUT_MS;
      const outcomes = await Promise.all(
        READINESS_CHECKS.map((name) => runCheck(name, app.deps.readiness[name], timeout)),
      );
      void reply.header("cache-control", "no-store");
      return {
        checkedAt: app.now().toISOString(),
        dependencies: outcomes.map((outcome) => ({
          name: outcome.name,
          state: outcome.ok ? ("ok" as const) : ("down" as const),
          ...(outcome.ok ? {} : { detail: outcome.reason }),
        })),
      };
    },
  );

  app.get(
    "/admin/audit-log",
    {
      config: { permission: "member:manage" },
      schema: {
        tags: ["Admin"],
        summary: "The audit log, newest first. The stored details are not returned.",
        security: [{ session: [] }],
        querystring: AuditQuery,
        response: { 200: AuditPage, ...problemResponses(400, 401, 403) },
      },
    },
    async (request, reply) => {
      const { actor, organisation, action, from, to, cursor } = request.query;
      const before = cursor === undefined ? undefined : BigInt(cursor);
      const rows = await db
        .select({
          id: auditLog.id,
          at: auditLog.at,
          actorType: auditLog.actorType,
          action: auditLog.action,
          targetType: auditLog.targetType,
          targetId: auditLog.targetId,
          actorName: users.displayName,
          organisationName: organisations.name,
        })
        .from(auditLog)
        .leftJoin(
          users,
          sql`${auditLog.actorType} = 'user' and ${auditLog.actorId} = cast(${users.id} as text)`,
        )
        .leftJoin(organisations, eq(organisations.id, auditLog.organisationId))
        .where(
          and(
            actor === undefined ? undefined : ilike(users.displayName, `%${actor.replace(/[%_]/g, "")}%`),
            organisation === undefined
              ? undefined
              : ilike(organisations.name, `%${organisation.replace(/[%_]/g, "")}%`),
            action === undefined ? undefined : eq(auditLog.action, action),
            from === undefined ? undefined : gte(auditLog.at, new Date(from)),
            to === undefined ? undefined : lt(auditLog.at, new Date(to)),
            before === undefined ? undefined : lt(auditLog.id, before),
          ),
        )
        .orderBy(desc(auditLog.id))
        .limit(PAGE + 1);
      const page = rows.slice(0, PAGE);
      const last = page.at(-1);
      void reply.header("cache-control", "no-store");
      return {
        items: page.map((row) => {
          const target = [row.targetType, row.targetId]
            .filter((part) => part != null && part !== "")
            .join(" ");
          return {
            id: row.id.toString(),
            at: row.at.toISOString(),
            actor: {
              name: row.actorName ?? row.actorType,
              ...(row.organisationName === null ? {} : { organisation: row.organisationName }),
            },
            action: row.action,
            ...(target === "" ? {} : { target: target.slice(0, 200) }),
            redacted: ["details"],
          };
        }),
        nextCursor: rows.length > PAGE && last !== undefined ? last.id.toString() : null,
      };
    },
  );

  done();
};
