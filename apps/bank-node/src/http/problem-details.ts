/*
 * Every error the bank node returns is an RFC 9457 problem document (`application/problem+json`) that
 * parses with `ProblemDetails` from @clearshade/shared, and carries `instance` (the path) and
 * `requestId`.
 *
 * How an error becomes a problem:
 *   - a request that fails its zod schema: `validation-error` 400, with `errors[] { path, message }`;
 *   - a `ProblemError` thrown by a route: as thrown;
 *   - an error raised by Fastify itself (code `FST_…`) with a 4xx status: by that status, with a
 *     fixed detail (413, 415, malformed JSON as 400, and so on);
 *   - anything else, including a response that fails its own schema: `internal-error` 500 with a
 *     fixed detail. The stack goes to the log and never to the client.
 *
 * Only Fastify's own errors are trusted for their status: a library error that happens to carry
 * `statusCode: 404` from some upstream is a failure of ours, so it is a 500.
 */
import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";
import type { Socket } from "node:net";

import type { ProblemDetails, ProblemSlug } from "@clearshade/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";

import { ProblemError, problemOf, type FieldError } from "./errors.js";
import { REQUEST_ID_HEADER } from "./request-id.js";

export const PROBLEM_CONTENT_TYPE = "application/problem+json; charset=utf-8";

/** Problem types for the statuses Fastify raises by itself. Other 4xx statuses use `about:blank`. */
const SLUG_BY_STATUS: Record<number, ProblemSlug> = {
  400: "validation-error",
  401: "unauthenticated",
  403: "forbidden",
  404: "not-found",
  409: "conflict",
  413: "payload-too-large",
  415: "unsupported-media-type",
  429: "rate-limited",
  503: "dependency-unavailable",
};

/** Fixed wording for Fastify's own errors, so that nothing a caller sent is echoed back. */
const DETAIL_BY_CODE: Record<string, string> = {
  FST_ERR_CTP_INVALID_JSON_BODY: "The request body is not valid JSON.",
  FST_ERR_CTP_EMPTY_JSON_BODY: "The request body is empty, but its content type says JSON.",
  FST_ERR_CTP_INVALID_CONTENT_LENGTH: "The Content-Length header does not match the body.",
  FST_ERR_CTP_BODY_TOO_LARGE: "The request body is larger than this endpoint accepts.",
  FST_ERR_CTP_INVALID_MEDIA_TYPE: "This endpoint does not accept that content type.",
  FST_ERR_BAD_URL: "The request address is not a valid URL.",
  FST_ERR_MAX_PARAM_LENGTH: "A part of the request address is too long.",
};

export const INTERNAL_DETAIL =
  "The bank node failed to handle the request. Quote the request ID when reporting it.";

/** The path of a request URL, without its query (a query can hold a bill number). */
export function pathOf(url: string): string {
  const end = url.indexOf("?");
  return end === -1 ? url : url.slice(0, end);
}

type FastifyLikeError = { code: string; statusCode: number };

function isFastifyError(error: unknown): error is FastifyLikeError {
  if (typeof error !== "object" || error === null) return false;
  const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
  return typeof code === "string" && code.startsWith("FST_") && typeof statusCode === "number";
}

/** `body` errors are named by field (`consignee.name`); the others say where they are (`querystring.limit`). */
function fieldPath(context: string | undefined, instancePath: string): string {
  const fields = instancePath.split("/").filter((part) => part !== "");
  const parts = context === undefined || context === "body" ? fields : [context, ...fields];
  return parts.length === 0 ? (context ?? "body") : parts.join(".");
}

/** The problem for anything thrown while a request is handled, and the headers that go with it. */
export function problemFor(error: unknown): { problem: ProblemDetails; headers: Record<string, string> } {
  if (error instanceof ProblemError) return { problem: error.toProblem(), headers: error.headers };

  if (hasZodFastifySchemaValidationErrors(error)) {
    const context = (error as { validationContext?: string }).validationContext;
    // An ID in the path that cannot be one names nothing: the same answer as a well-formed ID
    // that names nothing. The console shows its "not found" page for both.
    if (context === "params") return { problem: problemOf("not-found"), headers: {} };
    const errors: FieldError[] = error.validation.map((issue) => ({
      path: fieldPath(context, issue.instancePath),
      message: issue.message ?? "Not valid",
    }));
    return { problem: problemOf("validation-error", { errors }), headers: {} };
  }

  if (isFastifyError(error) && error.statusCode >= 400 && error.statusCode < 500) {
    const status = error.statusCode;
    const detail = DETAIL_BY_CODE[error.code];
    const slug = SLUG_BY_STATUS[status];
    if (slug !== undefined) return { problem: problemOf(slug, { detail }), headers: {} };
    const problem: ProblemDetails = {
      type: "about:blank",
      title: STATUS_CODES[status] ?? `HTTP ${status}`,
      status,
      ...(detail === undefined ? {} : { detail }),
    };
    return { problem, headers: {} };
  }

  return { problem: problemOf("internal-error", { detail: INTERNAL_DETAIL }), headers: {} };
}

/** Sends a problem document. The body is written here, so no route schema can change its shape. */
export function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  problem: ProblemDetails,
  headers: Record<string, string> = {},
): FastifyReply {
  const body: ProblemDetails = { ...problem, instance: pathOf(request.url), requestId: request.id };
  return reply
    .code(problem.status)
    .headers(headers)
    .header("cache-control", "no-store")
    .type(PROBLEM_CONTENT_TYPE)
    .send(JSON.stringify(body));
}

function handleError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const { problem, headers } = problemFor(error);
  if (problem.status >= 500) request.log.error({ err: error }, "request failed");
  if (reply.raw.headersSent) {
    // Too late for a problem document: a body is already on its way. End the connection.
    reply.raw.destroy();
    return;
  }
  sendProblem(request, reply, problem, headers);
}

/**
 * Fastify's `frameworkErrors` option: errors found before a route is chosen (a URL that cannot be
 * decoded, a path parameter that is too long). Without it Fastify answers these in its own format.
 */
export function frameworkErrorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  // No hook has run for this request, so the header the onSend hook adds is set here.
  reply.header(REQUEST_ID_HEADER, request.id);
  handleError(error, request, reply);
}

/**
 * Fastify's `clientErrorHandler` option: bytes that are not an HTTP request (a broken header, a
 * header block that is too large). There is no request yet, so the answer is written to the socket.
 */
export function clientErrorHandler(
  this: FastifyInstance,
  error: Error & { code?: string },
  socket: Socket,
): void {
  if (error.code === "ECONNRESET" || !socket.writable) {
    socket.destroy();
    return;
  }
  const status =
    error.code === "HPE_HEADER_OVERFLOW" ? 431 : error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408 : 400;
  const requestId = randomUUID();
  const detail = "The bytes received are not a valid HTTP request.";
  const problem: ProblemDetails =
    status === 400
      ? problemOf("validation-error", { detail })
      : { type: "about:blank", title: STATUS_CODES[status] ?? `HTTP ${status}`, status, detail };
  const body = JSON.stringify({ ...problem, requestId } satisfies ProblemDetails);
  // The parser's error code is one of Node's constants; nothing the client sent is logged.
  this.log.debug({ requestId, code: error.code, statusCode: status }, "client error");
  socket.end(
    [
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}`,
      `content-type: ${PROBLEM_CONTENT_TYPE}`,
      `content-length: ${Buffer.byteLength(body)}`,
      `${REQUEST_ID_HEADER}: ${requestId}`,
      "cache-control: no-store",
      "connection: close",
      "",
      body,
    ].join("\r\n"),
  );
}

export const problemDetailsPlugin = fp(
  (app: FastifyInstance, options: { notFound: boolean }, done: (error?: Error) => void) => {
    app.setErrorHandler(handleError);
    // With the console mounted, the console host owns the not-found handler: an unknown page
    // address returns the app (console-host.ts).
    if (options.notFound)
      app.setNotFoundHandler((request, reply) => {
        sendProblem(request, reply, problemOf("not-found", { detail: "No route has this method and path." }));
      });
    done();
  },
  { name: "problem-details" },
);
