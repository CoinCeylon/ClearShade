import { describe, expect, it } from "vitest";

import { notExported, renderApi, renderProblemTypes, schemaName } from "../src/docs/api.js";
import { fixtureOpenApi } from "./docs-fixtures.js";

const FILE = "docs/openapi/demo.json";

describe("renderApi", () => {
  it("renders the fixture: a section per tag, and per operation who may call it, its request and its responses", () => {
    expect(renderApi(fixtureOpenApi(), FILE)).toBe(
      [
        "From `docs/openapi/demo.json`: Demo API 0.1.0, OpenAPI 3.1.0. 4 operations.",
        "",
        "### Titles",
        "",
        "Bills of lading as titles.",
        "",
        "#### `GET /v1/titles`",
        "",
        "List titles.",
        "",
        "- **Who may call:** `session`",
        "- **Request body:** —",
        "",
        "| Parameter | In | Required | Type | Note |",
        "| --- | --- | --- | --- | --- |",
        "| `cursor` | query | no | string | Where the last page \\| ended. |",
        "| `limit` | query | yes | integer (int32) |  |",
        "",
        "| Status | Meaning | Body |",
        "| --- | --- | --- |",
        "| 200 | A page of titles. | array of `Title` (`application/json`) |",
        "| 401 | Not signed in. | `Problem` (`application/problem+json`) |",
        "",
        "#### `POST /v1/titles`",
        "",
        "Issue a title.",
        "",
        "Builds the mint transaction.",
        "",
        "- **Who may call:** `apiKey` with `titles:issue`; or `session`",
        "- **Request body:** `IssueTitle` (`application/json`)",
        "",
        "| Status | Meaning | Body |",
        "| --- | --- | --- |",
        "| 201 | Issued. | — |",
        "",
        "### Health",
        "",
        "#### `GET /healthz`",
        "",
        "- **Who may call:** Anyone: no authentication",
        "- **Request body:** —",
        "",
        "| Status | Meaning | Body |",
        "| --- | --- | --- |",
        "| 200 | Up. | — |",
        "",
        "### Other",
        "",
        "#### `DELETE /v1/old`",
        "",
        "**Deprecated.**",
        "",
        "- **Who may call:** `session`",
        "- **Request body:** —",
      ].join("\n"),
    );
  });

  it("counts one operation in the singular", () => {
    const document = { ...fixtureOpenApi(), paths: { "/healthz": { get: { responses: {} } } } };
    expect(renderApi(document, FILE)).toContain("OpenAPI 3.1.0. 1 operation.\n");
  });

  it("renders a document without paths", () => {
    expect(renderApi({ openapi: "3.1.0", info: { title: "Empty", version: "1" } }, FILE)).toBe(
      "From `docs/openapi/demo.json`: Empty 1, OpenAPI 3.1.0. 0 operations.",
    );
  });

  it("orders paths by text and methods as get, post, put, patch, delete", () => {
    const operation = { responses: {} };
    const document = {
      openapi: "3.1.0",
      info: { title: "Order", version: "1" },
      paths: {
        "/v1/b": { delete: operation, patch: operation, put: operation, post: operation, get: operation },
        "/v1/B": { get: operation },
        "/v1/a": { get: operation, parameters: [], head: operation },
      },
    };
    const headings = [...renderApi(document, FILE).matchAll(/^#### `(.+)`$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      "GET /v1/B",
      "GET /v1/a",
      "GET /v1/b",
      "POST /v1/b",
      "PUT /v1/b",
      "PATCH /v1/b",
      "DELETE /v1/b",
    ]);
  });

  it("puts declared tags first in their order, then other tags by name, then the untagged", () => {
    const operation = (tag?: string) => ({
      ...(tag === undefined ? {} : { tags: [tag, "Ignored"] }),
      responses: {},
    });
    const document = {
      openapi: "3.1.0",
      info: { title: "Tags", version: "1" },
      tags: [{ name: "Unused" }, { name: "Zulu" }, { name: "Alpha" }],
      paths: {
        "/1": { get: operation("Mike") },
        "/2": { get: operation() },
        "/3": { get: operation("Alpha") },
        "/4": { get: operation("Bravo") },
        "/5": { get: operation("Zulu") },
      },
    };
    const sections = [...renderApi(document, FILE).matchAll(/^### (.+)$/gm)].map((match) => match[1]);
    expect(sections).toEqual(["Zulu", "Alpha", "Bravo", "Mike", "Other"]);
  });

  it("keeps a declared tag named Other in its declared place, once", () => {
    const document = {
      openapi: "3.1.0",
      info: { title: "Tags", version: "1" },
      tags: [{ name: "Other" }, { name: "Alpha" }],
      paths: { "/1": { get: { tags: ["Alpha"], responses: {} } }, "/2": { get: { responses: {} } } },
    };
    const sections = [...renderApi(document, FILE).matchAll(/^### (.+)$/gm)].map((match) => match[1]);
    expect(sections).toEqual(["Other", "Alpha"]);
  });

  it("orders responses by status, with ranges and the default after the exact codes", () => {
    const response = (description: string) => ({ description });
    const document = {
      openapi: "3.1.0",
      info: { title: "Responses", version: "1" },
      paths: {
        "/x": {
          get: {
            responses: {
              default: response("Anything else."),
              "4XX": response("Refused."),
              "200": response("Done."),
            },
          },
        },
      },
    };
    expect(renderApi(document, FILE)).toContain(
      "| 200 | Done. | — |\n| 4XX | Refused. | — |\n| default | Anything else. | — |",
    );
  });

  it("says so when neither the operation nor the document states who may call", () => {
    const document = { ...fixtureOpenApi(), security: undefined };
    const text = renderApi(document, FILE);
    expect(text).toContain(
      "#### `GET /v1/titles`\n\nList titles.\n\n- **Who may call:** Not stated in the OpenAPI document",
    );
    expect(text).toContain("- **Who may call:** `apiKey` with `titles:issue`; or `session`");
    expect(text).toContain("- **Who may call:** Anyone: no authentication");
  });

  it("reads an empty requirement as no authentication, and several schemes in one requirement as all of them", () => {
    const document = {
      openapi: "3.1.0",
      info: { title: "Security", version: "1" },
      security: [{ session: [] }],
      paths: {
        "/open": { get: { security: [{}], responses: {} } },
        "/both": { get: { security: [{ session: [], csrf: ["write", "admin"] }], responses: {} } },
        "/optional": { get: { security: [{}, { session: [] }], responses: {} } },
      },
    };
    const text = renderApi(document, FILE);
    expect(text).toContain("#### `GET /open`\n\n- **Who may call:** Anyone: no authentication");
    expect(text).toContain(
      "#### `GET /both`\n\n- **Who may call:** `session` and `csrf` with `write`, `admin`\n",
    );
    expect(text).not.toContain("#### `GET /optional`\n\n- **Who may call:** Anyone");
  });

  it("refuses a document that is not OpenAPI, and an operation in the wrong shape", () => {
    expect(() => renderApi({ swagger: "2.0" }, FILE)).toThrow();
    expect(() =>
      renderApi(
        {
          openapi: "3.1.0",
          info: { title: "Bad", version: "1" },
          paths: { "/x": { get: { tags: "Titles" } } },
        },
        FILE,
      ),
    ).toThrow();
  });
});

describe("schemaName", () => {
  it("names a schema by its component, or by its plain type", () => {
    expect(schemaName({ $ref: "#/components/schemas/Title" })).toBe("`Title`");
    expect(schemaName({ type: "string" })).toBe("string");
    expect(schemaName({ type: "string", format: "date-time" })).toBe("string (date-time)");
    expect(schemaName({ type: ["string", "null"] })).toBe("string or null");
    expect(schemaName({ type: "array", items: { type: "integer" } })).toBe("array of integer");
    expect(schemaName({ type: "array" })).toBe("array of —");
    expect(schemaName({})).toBe("—");
    expect(schemaName(undefined)).toBe("—");
    expect(schemaName("Title")).toBe("—");
  });
});

describe("blocks without an OpenAPI document", () => {
  it("says the document is not exported yet", () => {
    expect(notExported("docs/openapi/platform.json")).toBe(
      "Not exported yet: `docs/openapi/platform.json` does not exist. When it does, `pnpm docs:gen` renders it here.",
    );
  });
});

describe("renderProblemTypes", () => {
  it("lists the types in order, with their count", () => {
    expect(renderProblemTypes(["urn:x:problem:b", "urn:x:problem:a"])).toBe(
      [
        "From `PROBLEM_TYPES` in `packages/shared`: 2 types. A released type is never renamed.",
        "",
        "| Type |",
        "| --- |",
        "| `urn:x:problem:a` |",
        "| `urn:x:problem:b` |",
      ].join("\n"),
    );
  });

  it("leaves the caller's list in its order", () => {
    const types = ["urn:x:problem:b", "urn:x:problem:a"];
    renderProblemTypes(types);
    expect(types).toEqual(["urn:x:problem:b", "urn:x:problem:a"]);
  });

  it("refuses an empty list rather than print an empty table", () => {
    expect(() => renderProblemTypes([])).toThrow("No problem type is defined.");
  });
});
