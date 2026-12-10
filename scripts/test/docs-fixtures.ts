/* Small inputs for the document generator tests (#52). Everything here is made up. */

export const HASH = "ab".repeat(28);

/** One validator with one parameter, a datum behind a `$ref`, and a redeemer with two constructors. */
export function fixtureBlueprint() {
  return {
    preamble: {
      title: "demo/vault",
      version: "0.0.1",
      plutusVersion: "v3",
      compiler: { name: "Aiken", version: "v1.1.24+bacbeb3" },
    },
    validators: [
      {
        title: "vault.vault.spend",
        datum: { title: "datum", schema: { $ref: "#/definitions/demo~1types~1VaultDatum" } },
        redeemer: { title: "action", schema: { $ref: "#/definitions/demo~1types~1Action" } },
        parameters: [
          { title: "owner", schema: { $ref: "#/definitions/aiken~1crypto~1VerificationKeyHash" } },
        ],
        compiledCode: "00",
        hash: HASH,
      },
      {
        title: "vault.vault.else",
        redeemer: { schema: {} },
        parameters: [
          { title: "owner", schema: { $ref: "#/definitions/aiken~1crypto~1VerificationKeyHash" } },
        ],
        compiledCode: "00",
        hash: HASH,
      },
    ],
    definitions: {
      Int: { dataType: "integer" },
      "aiken/crypto/VerificationKeyHash": { title: "VerificationKeyHash", dataType: "bytes" },
      "demo/types/VaultDatum": {
        title: "VaultDatum",
        description: "What the vault holds,\nand for whom.",
        anyOf: [
          {
            title: "VaultDatum",
            dataType: "constructor",
            index: 0,
            fields: [
              {
                title: "owner",
                description: "May open | close the vault.",
                $ref: "#/definitions/aiken~1crypto~1VerificationKeyHash",
              },
              { title: "amount", $ref: "#/definitions/Int" },
            ],
          },
        ],
      },
      "demo/types/Action": {
        title: "Action",
        anyOf: [
          { title: "Open", dataType: "constructor", index: 0, fields: [] },
          { title: "Close", dataType: "constructor", index: 1, fields: [{ $ref: "#/definitions/Int" }] },
        ],
      },
    },
  };
}

/** A two-tag OpenAPI document with one operation of each kind the renderer treats differently. */
export function fixtureOpenApi() {
  return {
    openapi: "3.1.0",
    info: { title: "Demo API", version: "0.1.0" },
    tags: [{ name: "Titles", description: "Bills of lading as titles." }, { name: "Health" }],
    security: [{ session: [] }],
    paths: {
      "/v1/titles": {
        get: {
          tags: ["Titles"],
          summary: "List titles.",
          parameters: [
            {
              name: "cursor",
              in: "query",
              description: "Where the last page | ended.",
              schema: { type: "string" },
            },
            { name: "limit", in: "query", required: true, schema: { type: "integer", format: "int32" } },
          ],
          responses: {
            "401": {
              description: "Not signed in.",
              content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
            },
            "200": {
              description: "A page of titles.",
              content: {
                "application/json": {
                  schema: { type: "array", items: { $ref: "#/components/schemas/Title" } },
                },
              },
            },
          },
        },
        post: {
          tags: ["Titles"],
          summary: "Issue a title.",
          description: "Builds the mint transaction.",
          security: [{ apiKey: ["titles:issue"] }, { session: [] }],
          requestBody: {
            content: { "application/json": { schema: { $ref: "#/components/schemas/IssueTitle" } } },
          },
          responses: { "201": { description: "Issued." } },
        },
      },
      "/healthz": {
        get: { tags: ["Health"], security: [], responses: { "200": { description: "Up." } } },
      },
      "/v1/old": {
        delete: { deprecated: true, responses: {} },
      },
    },
  };
}
