/*
 * The response side of "secrets never leave" (#30): every body the node is about to send, an
 * error's problem document included, is checked against the secrets this process holds
 * (scrubber.ts). A body that holds one is not sent: the caller gets a 500 with fixed text, and
 * the log says which route it was, without the body.
 *
 * It is a net under the rule, not the rule: no route may put a secret in a response at all.
 * Files of the console are streams and are not read here; they are public by construction.
 */
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

import type { Scrubber } from "../scrubber.js";
import { problemOf } from "./errors.js";
import { INTERNAL_DETAIL, pathOf, PROBLEM_CONTENT_TYPE } from "./problem-details.js";

/** Headers that carry a credential to its own holder and are meant to. */
const CREDENTIAL_HEADERS = new Set(["set-cookie"]);

export const secretGuardPlugin = fp(
  (app: FastifyInstance, options: { scrubber: Scrubber }, done: (error?: Error) => void) => {
    const { scrubber } = options;

    app.addHook("onSend", (request, reply, payload: unknown, next) => {
      for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (CREDENTIAL_HEADERS.has(name) || value === undefined) continue;
        if (scrubber.holds(Array.isArray(value) ? value.join("\n") : String(value))) {
          reply.removeHeader(name);
          request.log.error({ header: name }, "a response header held secret material and was removed");
        }
      }

      const text =
        typeof payload === "string"
          ? payload
          : Buffer.isBuffer(payload)
            ? payload.toString("utf8")
            : undefined;
      if (text === undefined || !scrubber.holds(text)) {
        next(null, payload);
        return;
      }
      request.log.error(
        { route: request.is404 ? undefined : request.routeOptions.url, statusCode: reply.statusCode },
        "a response held secret material and was withheld",
      );
      void reply.code(500).header("cache-control", "no-store").type(PROBLEM_CONTENT_TYPE);
      next(
        null,
        JSON.stringify({
          ...problemOf("internal-error", { detail: INTERNAL_DETAIL }),
          instance: pathOf(request.url),
          requestId: request.id,
        }),
      );
    });
    done();
  },
  { name: "secret-guard" },
);
