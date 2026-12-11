import { afterEach, describe, expect, it } from "vitest";

import type { App } from "../src/app.js";
import { testApp } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

type Operation = {
  tags?: string[];
  summary?: string;
  responses?: Record<
    string,
    { description?: string; content?: Record<string, { schema?: { $ref?: string } }> }
  >;
};
type Document = {
  openapi: string;
  info: { title: string; version: string };
  tags: { name: string }[];
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, { type?: string; properties?: Record<string, unknown> }> };
};

async function document(): Promise<Document> {
  app = (await testApp()).app;
  const response = await app.inject({ method: "GET", url: "/docs/json" });
  expect(response.statusCode).toBe(200);
  expect(response.headers["content-type"]).toContain("application/json");
  return response.json<Document>();
}

describe("OpenAPI", () => {
  it("openapi_document_is_3_1", async () => {
    const doc = await document();
    expect(doc.openapi).toMatch(/^3\.1/);
    expect(doc.info).toEqual({ title: "ClearShade platform API", version: "0.1.0" });
  });

  it("lists every route, and none of the Swagger UI's own", async () => {
    const doc = await document();
    const operations = Object.entries(doc.paths)
      .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`))
      .sort();
    expect(operations).toEqual([
      "DELETE /v1/webhook-endpoints/{id}",
      "GET /healthz",
      "GET /readyz",
      "GET /v1/admin/audit-log",
      "GET /v1/admin/health",
      "GET /v1/admin/members",
      "GET /v1/admin/midnight-members",
      "GET /v1/api-keys",
      "GET /v1/auth/session",
      "GET /v1/banks",
      "GET /v1/bl-lookup",
      "GET /v1/checker-key",
      "GET /v1/checks",
      "GET /v1/checks/{id}",
      "GET /v1/events",
      "GET /v1/financing-requests",
      "GET /v1/financing-requests/{id}",
      "GET /v1/listings",
      "GET /v1/listings/{id}",
      "GET /v1/listings/{id}/release-transaction",
      "GET /v1/me/wallet",
      "GET /v1/organisations",
      "GET /v1/ping",
      "GET /v1/titles",
      "GET /v1/titles/{id}",
      "GET /v1/titles/{id}/documents",
      "GET /v1/transactions/{id}",
      "GET /v1/webhook-endpoints",
      "POST /v1/api-keys",
      "POST /v1/api-keys/{id}/revoke",
      "POST /v1/auth/sign-in",
      "POST /v1/auth/sign-out",
      "POST /v1/financing-requests",
      "POST /v1/financing-requests/{id}/decline",
      "POST /v1/listings/{id}/approve",
      "POST /v1/listings/{id}/buy-transaction",
      "POST /v1/listings/{id}/cancel",
      "POST /v1/listings/{id}/confirm-funds",
      "POST /v1/listings/{id}/release-transaction",
      "POST /v1/me/wallet",
      "POST /v1/me/wallet/challenge",
      "POST /v1/titles",
      "POST /v1/titles/{id}/checks",
      "POST /v1/titles/{id}/documents",
      "POST /v1/titles/{id}/enforce-transactions",
      "POST /v1/titles/{id}/listings",
      "POST /v1/titles/{id}/pledge-transactions",
      "POST /v1/titles/{id}/release-pledge-transactions",
      "POST /v1/titles/{id}/surrender",
      "POST /v1/titles/{id}/surrender-transaction",
      "POST /v1/titles/{id}/transfer",
      "POST /v1/transactions/{id}/witnesses",
      "POST /v1/webhook-endpoints",
      "POST /v1/webhook-endpoints/{id}/rotate-secret",
    ]);
  });

  it("gives every operation a tag the document declares, a summary and its responses", async () => {
    const doc = await document();
    const declared = doc.tags.map((tag) => tag.name);
    for (const [path, methods] of Object.entries(doc.paths))
      for (const operation of Object.values(methods)) {
        expect(operation.tags?.length, path).toBe(1);
        expect(declared, path).toContain(operation.tags?.[0]);
        expect(operation.summary, path).toBeTruthy();
        const statuses = Object.keys(operation.responses ?? {});
        expect(
          statuses.some((status) => status.startsWith("2")),
          path,
        ).toBe(true);
        expect(statuses, path).toContain("500");
        // What each status means is said in words, for the reference.
        for (const response of Object.values(operation.responses ?? {})) {
          expect(response.description, path).toBeTruthy();
          expect(response.description, path).not.toBe("Default Response");
        }
      }
  });

  it("defines the problem document once and references it from every error response", async () => {
    const doc = await document();
    expect(Object.keys(doc.components.schemas)).toEqual(["ProblemDetails"]);
    expect(Object.keys(doc.components.schemas.ProblemDetails?.properties ?? {}).sort()).toEqual([
      "detail",
      "errors",
      "instance",
      "requestId",
      "status",
      "title",
      "type",
    ]);

    let errorResponses = 0;
    for (const methods of Object.values(doc.paths))
      for (const operation of Object.values(methods))
        for (const [status, response] of Object.entries(operation.responses ?? {})) {
          if (Number(status) < 400) continue;
          errorResponses += 1;
          expect(response.description).toBeTruthy();
          expect(response.content).toEqual({
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetails" } },
          });
        }
    expect(errorResponses).toBeGreaterThan(20);
  });

  it("describes hiddenText in the answer of GET /v1/checks/{id}: beside the signed report, as plain text (#60)", async () => {
    type Schema = {
      type?: string | string[];
      properties?: Record<string, Schema>;
      items?: Schema;
      required?: string[];
      maxItems?: number;
      maxLength?: number;
      enum?: unknown[];
      additionalProperties?: boolean;
    };
    const doc = (await document()) as unknown as {
      paths: Record<
        string,
        Record<string, { responses: Record<string, { content?: Record<string, { schema?: Schema }> }> }>
      >;
    };
    const answer = doc.paths["/v1/checks/{id}"]?.get?.responses["200"]?.content?.["application/json"]?.schema;
    expect(answer?.properties).toBeDefined();
    const extraction = answer?.properties?.extraction;
    expect(extraction?.properties?.signed?.enum).toEqual([false]);
    const painted = extraction?.properties?.documents?.items;
    const hidden = painted?.properties?.hiddenText;
    expect(Object.keys(hidden?.properties ?? {}).sort()).toEqual(["found", "pages", "snippets"]);
    expect(hidden?.required?.slice().sort()).toEqual(["found", "pages", "snippets"]);
    expect(hidden?.properties?.found?.type).toBe("boolean");
    expect(hidden?.properties?.pages?.items?.type).toBe("integer");
    expect(hidden?.additionalProperties).toBe(false);
    const snippets = hidden?.properties?.snippets;
    expect(snippets?.type).toBe("array");
    expect(snippets?.maxItems).toBe(5);
    expect(snippets?.items).toEqual({ type: "string", maxLength: 80 });
    expect(painted?.required).not.toContain("hiddenText");
    const report = answer?.properties?.report;
    expect(report).toBeDefined();
    expect(JSON.stringify(report)).not.toContain("hiddenText");
  });

  it("serves the Swagger UI at /docs", async () => {
    app = (await testApp()).app;
    const page = await app.inject({ method: "GET", url: "/docs" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("swagger-ui");

    // The page's own files load from this origin, as its policy requires.
    for (const file of ["swagger-ui-bundle.js", "swagger-initializer.js", "swagger-ui.css"]) {
      const asset = await app.inject({ method: "GET", url: `/docs/static/${file}` });
      expect(asset.statusCode, file).toBe(200);
    }
    // The page has no inline script: its policy would block one.
    expect(page.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it("says who may call each route: a session, or nobody in particular", async () => {
    const doc = (await document()) as unknown as {
      components: {
        securitySchemes: Record<string, { type: string; in?: string; name?: string; scheme?: string }>;
      };
      paths: Record<string, Record<string, { security?: Record<string, string[]>[] }>>;
    };
    expect(doc.components.securitySchemes).toMatchObject({
      session: { type: "apiKey", in: "cookie", name: "cs_session" },
      apiKey: { type: "http", scheme: "bearer" },
    });
    const security = (path: string, method: string) => doc.paths[path]?.[method]?.security;
    expect(security("/v1/auth/sign-in", "post")).toEqual([]);
    expect(security("/v1/ping", "get")).toEqual([]);
    for (const [path, method] of [
      ["/v1/auth/session", "get"],
      ["/v1/auth/sign-out", "post"],
      ["/v1/api-keys", "get"],
      ["/v1/api-keys", "post"],
      ["/v1/api-keys/{id}/revoke", "post"],
    ] as const)
      expect(security(path, method), `${method} ${path}`).toEqual([{ session: [] }]);
    // The feed is read by people and by systems.
    expect(security("/v1/events", "get")).toEqual([{ session: [] }, { apiKey: [] }]);
  });

  it("lists the demo routes only in demo mode", async () => {
    app = (await testApp({ env: { DEMO_MODE: "true" } })).app;
    const doc = (await app.inject({ method: "GET", url: "/docs/json" })).json<Document>();
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining(["/v1/auth/demo-users", "/v1/auth/demo-sign-in"]),
    );
  });
});
