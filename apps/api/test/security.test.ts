import { afterEach, describe, expect, it } from "vitest";

import type { App } from "../src/app.js";
import { DOCS_CSP } from "../src/plugins/openapi.js";
import { API_CSP } from "../src/plugins/security.js";
import { testApp, VALID_ENV } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const WEB = VALID_ENV.WEB_ORIGIN!;
const CORS_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-expose-headers",
];

describe("security headers", () => {
  it("allows nothing in the API's content security policy", () => {
    expect(API_CSP.split(";").map((part) => part.trim())).toEqual([
      "default-src 'none'",
      "frame-ancestors 'none'",
    ]);
  });

  it("security_headers_present", async () => {
    app = (await testApp()).app;
    app.get("/test/throws", () => {
      throw new Error("boom");
    });
    // On an answer, a 404, a validation error and a failure alike.
    for (const url of ["/healthz", "/v1/ping", "/nope", "/v1/ping?echo=!", "/test/throws"]) {
      const { headers } = await app.inject({ method: "GET", url });
      expect(headers["content-security-policy"], url).toBe(API_CSP);
      expect(headers["x-content-type-options"], url).toBe("nosniff");
      expect(headers["x-frame-options"], url).toBe("DENY");
      expect(headers["referrer-policy"], url).toBe("no-referrer");
      expect(headers["cross-origin-resource-policy"], url).toBe("same-origin");
      expect(headers["x-request-id"], url).toBeTruthy();
      expect(headers["x-powered-by"], url).toBeUndefined();
      // Plain http on this machine: HSTS would mean nothing.
      expect(headers["strict-transport-security"], url).toBeUndefined();
    }
  });

  it("sends HSTS in production only", async () => {
    app = (await testApp({ env: { NODE_ENV: "production" } })).app;
    const { headers } = await app.inject({ method: "GET", url: "/healthz" });
    expect(headers["strict-transport-security"]).toBe("max-age=15552000; includeSubDomains");
  });

  it("gives the Swagger UI its own policy, and no other route", async () => {
    app = (await testApp()).app;
    const docs = await app.inject({ method: "GET", url: "/docs" });
    expect(docs.headers["content-security-policy"]).toBe(DOCS_CSP);
    expect(DOCS_CSP).toContain("script-src 'self'");
    expect(DOCS_CSP).toContain("frame-ancestors 'none'");
    expect(DOCS_CSP).not.toMatch(/unsafe-inline|unsafe-eval|https:|\*/);
    const api = await app.inject({ method: "GET", url: "/v1/ping" });
    expect(api.headers["content-security-policy"]).toBe(API_CSP);
  });
});

describe("CORS", () => {
  it("cors_allows_only_web_origin", async () => {
    app = (await testApp()).app;

    const allowed = await app.inject({ method: "GET", url: "/v1/ping", headers: { origin: WEB } });
    expect(allowed.headers["access-control-allow-origin"]).toBe(WEB);
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    // A page may read the request ID, and how long to wait after a 429.
    expect(allowed.headers["access-control-expose-headers"]).toBe("x-request-id, retry-after");

    for (const origin of [
      "https://evil.example",
      "http://localhost:3001",
      "https://localhost:3000",
      "http://localhost:3000.evil.example",
      "http://bank-a.localhost:4101",
      "null",
    ]) {
      const refused = await app.inject({ method: "GET", url: "/v1/ping", headers: { origin } });
      // The request is still answered; a browser on that origin just may not read it.
      expect(refused.statusCode, origin).toBe(200);
      for (const header of CORS_HEADERS)
        expect(refused.headers[header], `${origin} ${header}`).toBeUndefined();
    }

    // Errors carry the same answer to the same question.
    const notFound = await app.inject({ method: "GET", url: "/nope", headers: { origin: WEB } });
    expect(notFound.headers["access-control-allow-origin"]).toBe(WEB);
    const notFoundElsewhere = await app.inject({
      method: "GET",
      url: "/nope",
      headers: { origin: "https://evil.example" },
    });
    expect(notFoundElsewhere.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers a preflight from the web app with the allowed headers and methods", async () => {
    app = (await testApp()).app;
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/v1/ping",
      headers: {
        origin: WEB,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,x-csrf-token,idempotency-key",
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers["access-control-allow-origin"]).toBe(WEB);
    expect(preflight.headers["access-control-allow-credentials"]).toBe("true");
    expect(preflight.headers["access-control-allow-headers"]).toBe(
      "content-type, authorization, idempotency-key, x-csrf-token, x-request-id",
    );
    expect(preflight.headers["access-control-allow-methods"]).toBe("GET, HEAD, POST");

    const elsewhere = await app.inject({
      method: "OPTIONS",
      url: "/v1/ping",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    for (const header of CORS_HEADERS) expect(elsewhere.headers[header], header).toBeUndefined();
  });
});
