/*
 * Webhook endpoints for an organisation (issue #58). The secret is returned once, when the
 * endpoint is created or its secret is rotated. A later read does not have it, and it is never
 * written to the log.
 */
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";

import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { webhookEndpoints } from "../../db/schema.js";
import { dependencyUnavailable, notFound, problemResponses, validationError } from "../../errors.js";
import { sealWebhookSecret } from "../../webhooks/secret.js";
import { webhookTarget } from "../../webhooks/ssrf.js";

const Created = z
  .strictObject({
    id: z.uuid(),
    secret: z.string().describe("Shown once. It looks like whsec_ and then the secret."),
  })
  .describe("The endpoint, and its secret. The secret is not stored where a later read can return it.");

const Listed = z
  .strictObject({
    items: z.array(
      z.strictObject({
        id: z.uuid(),
        url: z.string(),
        eventTypes: z.array(z.string()),
        active: z.boolean(),
        createdAt: z.iso.datetime(),
      }),
    ),
  })
  .describe("The caller's webhook endpoints. No secret.");

const Body = z.strictObject({
  url: z.string().min(8).max(500),
  eventTypes: z
    .array(z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/))
    .max(20)
    .optional(),
});

const resolveHost = async (hostname: string) => {
  const found = await lookup(hostname, { all: true });
  return found.map((record) => record.address);
};

export const webhookRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const master = () => {
    const key = app.config.CUSTODY_MASTER_KEY;
    if (key === undefined)
      throw dependencyUnavailable("Webhook secrets cannot be stored until a master key is set.");
    return key;
  };

  app.get(
    "/webhook-endpoints",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["Events"],
        summary: "The caller's webhook endpoints. The secret is not included.",
        security: [{ session: [] }, { apiKey: [] }],
        response: { 200: Listed, ...problemResponses(401, 403) },
      },
    },
    async (request, reply) => {
      if (request.principal.kind === "public") throw notFound();
      const rows = await db
        .select({
          id: webhookEndpoints.id,
          url: webhookEndpoints.url,
          eventTypes: webhookEndpoints.eventTypes,
          active: webhookEndpoints.active,
          createdAt: webhookEndpoints.createdAt,
        })
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.organisationId, request.principal.organisationId));
      void reply.header("cache-control", "no-store");
      return {
        items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
      };
    },
  );

  app.post(
    "/webhook-endpoints",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["Events"],
        summary: "Register a webhook. The secret is in this answer and nowhere else.",
        security: [{ session: [] }, { apiKey: [] }],
        body: Body,
        response: { 201: Created, ...problemResponses(400, 401, 403, 503) },
      },
    },
    async (request, reply) => {
      if (request.principal.kind === "public") throw notFound();
      const key = master();
      const target = await webhookTarget(request.body.url, app.config.DEMO_MODE, resolveHost);
      if (!target.ok) throw validationError([{ path: "url", message: target.reason }]);
      const secret = randomBytes(32);
      const sealed = await sealWebhookSecret(key, secret);
      const [row] = await db
        .insert(webhookEndpoints)
        .values({
          organisationId: request.principal.organisationId,
          url: target.url.href,
          eventTypes: request.body.eventTypes ?? [],
          secretCiphertext: sealed.ciphertext,
          secretWrappedKey: sealed.wrappedKey,
        })
        .returning({ id: webhookEndpoints.id });
      if (row === undefined) throw new Error("the webhook endpoint was not stored");
      void reply.code(201).header("cache-control", "no-store");
      return { id: row.id, secret: `whsec_${secret.toString("base64url")}` };
    },
  );

  app.delete(
    "/webhook-endpoints/:id",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["Events"],
        summary: "Remove a webhook endpoint. Deliveries that were waiting are dropped with it.",
        security: [{ session: [] }, { apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        response: { 204: z.undefined().describe("Removed. No body."), ...problemResponses(401, 403, 404) },
      },
    },
    async (request, reply) => {
      if (request.principal.kind === "public") throw notFound();
      const removed = await db
        .delete(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.id, request.params.id),
            eq(webhookEndpoints.organisationId, request.principal.organisationId),
          ),
        )
        .returning({ id: webhookEndpoints.id });
      if (removed.length === 0) throw notFound("No webhook endpoint has this ID.");
      return reply.code(204).send(undefined);
    },
  );

  app.post(
    "/webhook-endpoints/:id/rotate-secret",
    {
      config: { permission: "api-key:manage-own" },
      schema: {
        tags: ["Events"],
        summary: "Replace the secret. The previous one still verifies for 24 hours.",
        security: [{ session: [] }, { apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        response: { 200: Created, ...problemResponses(401, 403, 404, 503) },
      },
    },
    async (request, reply) => {
      if (request.principal.kind === "public") throw notFound();
      const key = master();
      const [current] = await db
        .select()
        .from(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.id, request.params.id),
            eq(webhookEndpoints.organisationId, request.principal.organisationId),
          ),
        );
      if (current === undefined) throw notFound("No webhook endpoint has this ID.");
      const secret = randomBytes(32);
      const sealed = await sealWebhookSecret(key, secret);
      await db
        .update(webhookEndpoints)
        .set({
          previousCiphertext: current.secretCiphertext,
          previousWrappedKey: current.secretWrappedKey,
          previousUntil: new Date(app.now().getTime() + 24 * 60 * 60 * 1000),
          secretCiphertext: sealed.ciphertext,
          secretWrappedKey: sealed.wrappedKey,
        })
        .where(eq(webhookEndpoints.id, current.id));
      void reply.header("cache-control", "no-store");
      return { id: current.id, secret: `whsec_${secret.toString("base64url")}` };
    },
  );

  done();
};
