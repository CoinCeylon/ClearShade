/*
 * Security headers and CORS (DESIGN §12.1, threats T16 and T19).
 *
 * The API returns JSON, never a page, so its Content-Security-Policy allows nothing at all. The
 * one exception is the Swagger UI under /docs, which sets its own policy (plugins/openapi.ts).
 *
 * CORS allows exactly one origin: the web app. Bank consoles are served by their bank nodes and
 * never call the platform from a browser, and bank nodes and simulators are not browsers, so no
 * other origin is ever allowed. CORS is not access control: a request from another origin is still
 * handled, it only gets no allow headers, so a browser will not let that page read the answer.
 *
 * The 1 MiB body limit is set where the Fastify instance is made (app.ts); upload routes set their own.
 */
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";

import type { Config } from "../config.js";
import { REQUEST_ID_HEADER } from "./request-id.js";

/** JSON bodies up to 1 MiB. */
export const BODY_LIMIT_BYTES = 1_048_576;

/** The policy on every API answer, as helmet writes it. */
export const API_CSP = "default-src 'none';frame-ancestors 'none'";

export const CORS_ALLOWED_HEADERS = [
  "content-type",
  "authorization",
  "idempotency-key",
  "x-csrf-token",
  REQUEST_ID_HEADER,
];

export const securityPlugin = fp(
  async (app: FastifyInstance, options: { config: Config }) => {
    const production = options.config.NODE_ENV === "production";

    await app.register(helmet, {
      contentSecurityPolicy: {
        useDefaults: false,
        directives: { "default-src": ["'none'"], "frame-ancestors": ["'none'"] },
      },
      // Only over HTTPS, which is production: on http://127.0.0.1 the header means nothing.
      strictTransportSecurity: production ? { maxAge: 15_552_000, includeSubDomains: true } : false,
      referrerPolicy: { policy: "no-referrer" },
      xFrameOptions: { action: "deny" },
    });

    const webOrigin = options.config.WEB_ORIGIN;
    await app.register(cors, {
      // Exactly the web app's origin gets the allow headers. For any other origin, and for a
      // request with no Origin header, the plugin adds nothing at all. (Given a list of origins it
      // would still send `access-control-allow-credentials` to an origin that is not on it.)
      origin: (origin, callback) => callback(null, origin === webOrigin ? webOrigin : false),
      credentials: true,
      // An OPTIONS request that is not a real preflight gets an empty 204, not the plugin's
      // plain-text 400: every error the API sends is a problem document.
      strictPreflight: false,
      methods: ["GET", "HEAD", "POST"],
      allowedHeaders: CORS_ALLOWED_HEADERS,
      // What a page on the web origin may read from an answer: the request ID to quote, and how long
      // to wait after a 429.
      exposedHeaders: [REQUEST_ID_HEADER, "retry-after"],
      maxAge: 600,
    });
  },
  { name: "security" },
);
