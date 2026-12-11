/*
 * The OpenAPI 3.1 document, built from the routes' zod schemas, and the Swagger UI at /docs
 * (`/docs/json` is the document itself).
 *
 * A schema named with `nameSchema` is written once under `components.schemas` and referenced
 * wherever it is used. `ProblemDetails` is named here, so every error response of every route
 * points at the same definition.
 */
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { ProblemDetails } from "@clearshade/shared";
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { jsonSchemaTransform, jsonSchemaTransformObject } from "fastify-type-provider-zod";
import { z } from "zod";

export const DOCS_PREFIX = "/docs";

export const API_INFO = { title: "ClearShade platform API", version: "0.1.0" } as const;

/** Tags in the order the reference lists them. A new group of routes adds its tag here. */
export const API_TAGS = [
  { name: "Health", description: "Whether the process is up and its dependencies answer." },
  { name: "Meta", description: "About the API itself." },
  { name: "Auth", description: "Sign-in, sign-out and the current session." },
  { name: "API keys", description: "Keys for an organisation's own systems." },
  {
    name: "Checks",
    description: "Trade documents and the AI document check: upload, start, read the signed report.",
  },
  { name: "Events", description: "The event feed an organisation's systems poll." },
  { name: "Titles", description: "Issuing, reading and moving titles." },
  { name: "Transactions", description: "Transactions the platform built: their status and their witnesses." },
  {
    name: "Financing",
    description: "Financing requests to one chosen member bank, and the member banks' B/L lookup.",
  },
  { name: "Listings", description: "Offering a title for sale, the lender's approval, and buying it." },
  { name: "Admin", description: "The consortium admin: members, health and the audit log." },
];

/** The two ways to prove who is calling. A route names the ones it accepts in `security`. */
export const SECURITY_SCHEMES = {
  session: {
    type: "apiKey",
    in: "cookie",
    name: "cs_session",
    description:
      "The session cookie set by sign-in. A request that changes something must also send `X-CSRF-Token` (from GET /v1/auth/session) and come from the web app's origin.",
  },
  apiKey: {
    type: "http",
    scheme: "bearer",
    description: "An organisation's API key: `Authorization: Bearer cs_test_xxxxxxxx`.",
  },
} as const;

/**
 * Gives a schema a name in the OpenAPI document. It uses zod's global registry, the one
 * `.describe()` and `.meta()` write to, so descriptions reach the document too.
 */
export function nameSchema(schema: z.ZodType, id: string): void {
  z.globalRegistry.add(schema, { ...z.globalRegistry.get(schema), id });
}
nameSchema(ProblemDetails, "ProblemDetails");

/**
 * The policy for the Swagger UI pages only. They load their own script and style files from this
 * origin and fetch the document from it; nothing else is allowed, and nothing may frame them.
 */
export const DOCS_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src 'self'",
  "font-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "script-src 'self'",
  "style-src 'self'",
].join("; ");

const withComponents = jsonSchemaTransformObject;

/**
 * Adds the named schemas to the document. The provider writes every named schema twice, as it is
 * read (`NameInput`) and as it is written (`Name`); the copy that nothing refers to is dropped, so
 * a schema used only in responses appears once.
 */
const transformObject: typeof withComponents = (input) => {
  const document = withComponents(input);
  const schemas = (document as { components?: { schemas?: Record<string, unknown> } }).components?.schemas;
  if (schemas === undefined) return document;
  const text = JSON.stringify(document);
  for (const name of Object.keys(schemas)) {
    const base = name.replace(/Input$/, "");
    const unused = !text.includes(`"$ref":"#/components/schemas/${name}"`);
    if (name !== base && base in schemas && unused) delete schemas[name];
  }
  return document;
};

export const openApiPlugin = fp(
  async (app: FastifyInstance) => {
    await app.register(swagger, {
      openapi: {
        openapi: "3.1.0",
        info: API_INFO,
        tags: API_TAGS,
        components: { securitySchemes: SECURITY_SCHEMES },
      },
      transform: jsonSchemaTransform,
      transformObject,
    });

    await app.register(swaggerUi, {
      routePrefix: DOCS_PREFIX,
      staticCSP: DOCS_CSP,
      // No call to validator.swagger.io: the page talks to this origin only.
      uiConfig: { validatorUrl: null },
    });
  },
  { name: "openapi" },
);
