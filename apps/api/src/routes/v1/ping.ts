/*
 * GET /v1/ping: the example route. Copy its shape for a new endpoint:
 *
 *   - `schema` holds zod schemas for whatever the route reads (`querystring`, `params`, `body`) and
 *     for every response. A request that does not match is refused with a 400 problem before the
 *     handler runs, and the handler's `request.query` (and so on) is typed from the schema;
 *   - `tags` and `summary` put the route in the OpenAPI document and in docs/API.md, and
 *     `.describe(...)` on a response schema says what that status means;
 *   - `...problemResponses(400)` lists the error statuses the route can answer with. Each one is the
 *     shared `ProblemDetails` document;
 *   - `config.permission` says who may call it: a permission of the matrix in auth/rbac.ts, or
 *     "public". A /v1 route without one stops the API at start-up;
 *   - the handler returns the response body. To fail, it throws a `ProblemError` (errors.ts).
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { z } from "zod";

import { problemResponses } from "../../errors.js";

const PingQuery = z.strictObject({
  echo: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,32}$/, "1 to 32 letters, digits or hyphens")
    .optional()
    .describe("Sent back as it is."),
});

const PingResponse = z
  .strictObject({
    pong: z.literal(true),
    echo: z.string().nullable(),
  })
  .describe("The API is reachable.");

export const pingRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  app.get(
    "/ping",
    {
      config: { permission: "public" },
      schema: {
        tags: ["Meta"],
        summary: "Answers pong. Shows that the API is reachable under /v1.",
        security: [],
        querystring: PingQuery,
        response: { 200: PingResponse, ...problemResponses(400) },
      },
    },
    (request) => ({ pong: true as const, echo: request.query.echo ?? null }),
  );
  done();
};
