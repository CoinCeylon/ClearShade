/*
 * Request IDs and the request log.
 *
 * Every request has an ID. A caller may send its own in `x-request-id`; it is used only if it is 8
 * to 64 letters, digits or hyphens, so nothing a caller sends can break a log line. The ID is on
 * every log line of the request (`requestId`), in every problem document, and echoed in the
 * `x-request-id` response header, so it can be passed on to a bank node and quoted in a report.
 *
 * The request log is one line per finished request: the route PATTERN (`/v1/titles/:id`, never the
 * raw URL, which can hold a bill number in its query), the method, the status and the duration.
 * No headers and no bodies.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

export const REQUEST_ID_HEADER = "x-request-id";

const VALID_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The caller's request ID if it is safe to use, otherwise undefined. */
export function incomingRequestId(header: string | string[] | undefined): string | undefined {
  return typeof header === "string" && VALID_REQUEST_ID.test(header) ? header : undefined;
}

/** Fastify's `genReqId`: the caller's ID when it is valid, otherwise a new UUID. */
export function genReqId(request: IncomingMessage): string {
  return incomingRequestId(request.headers[REQUEST_ID_HEADER]) ?? randomUUID();
}

declare module "fastify" {
  interface FastifyContextConfig {
    /** The level of this route's line in the request log. Health probes use "debug". */
    requestLogLevel?: "info" | "debug";
  }
}

export const requestIdPlugin = fp(
  (app: FastifyInstance, _options: Record<never, never>, done: (error?: Error) => void) => {
    app.addHook("onSend", (request, reply, payload, next) => {
      reply.header(REQUEST_ID_HEADER, request.id);
      next(null, payload);
    });

    app.addHook("onResponse", (request, reply, next) => {
      const level = request.routeOptions.config.requestLogLevel ?? "info";
      request.log[level](
        {
          method: request.method,
          // Undefined when no route matched: the raw URL is never logged.
          route: request.is404 ? undefined : request.routeOptions.url,
          statusCode: reply.statusCode,
          durationMs: Math.round(reply.elapsedTime),
        },
        "request completed",
      );
      next();
    });
    done();
  },
  { name: "request-id" },
);
