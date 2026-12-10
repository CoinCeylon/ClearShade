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
    expect(Object.keys(doc.paths).sort()).toEqual(["/healthz", "/readyz", "/v1/ping"]);
    for (const methods of Object.values(doc.paths)) expect(Object.keys(methods)).toEqual(["get"]);
  });

  it("gives every operation a tag the document declares, a summary and its responses", async () => {
    const doc = await document();
    const declared = doc.tags.map((tag) => tag.name);
    for (const [path, methods] of Object.entries(doc.paths))
      for (const operation of Object.values(methods)) {
        expect(operation.tags?.length, path).toBe(1);
        expect(declared, path).toContain(operation.tags?.[0]);
        expect(operation.summary, path).toBeTruthy();
        expect(Object.keys(operation.responses ?? {}), path).toContain("200");
        expect(Object.keys(operation.responses ?? {}), path).toContain("500");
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
    // /healthz: 500. /readyz: 500, 503. /v1/ping: 400, 500.
    expect(errorResponses).toBe(5);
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
});
