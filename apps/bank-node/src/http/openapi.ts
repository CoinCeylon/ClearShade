/*
 * The OpenAPI 3.1 document of the bank node's API (#39, step 11), built from the routes' zod
 * schemas. `GET /api/docs` gives it to a signed-in officer; `pnpm --filter
 * @clearshade/bank-node openapi` writes it to apps/bank-node/openapi.json.
 */
import swagger from "@fastify/swagger";
import type { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { jsonSchemaTransform } from "fastify-type-provider-zod";

export const API_INFO = {
  title: "ClearShade bank node API",
  version: "0.1.0",
  description:
    "The API a bank's own node serves to its console, to the other banks' nodes and to its own loan system. " +
    "Loan amounts, clients and terms never leave it.",
} as const;

export const API_TAGS = [
  { name: "Financing", description: "Financing requests, due diligence, the decision and the saga." },
  { name: "Loans", description: "The portfolio, one loan, enforcement." },
  { name: "Claims", description: "Claims in the financing registry, and the check of one shipment." },
  { name: "Sales", description: "Listings and bank-confirmed (Mode A) sales." },
  { name: "Reconciliation", description: "Alerts of the reconciliation job, and a run on demand." },
  { name: "Peers", description: "Messages from another bank's node, authenticated by an HMAC." },
  { name: "Loan booking", description: "For the bank's own loan system, with its own API key." },
  { name: "Demo", description: "Only in demo mode." },
];

export const openApiPlugin = fp(
  async (app: FastifyInstance) => {
    await app.register(swagger, {
      openapi: {
        openapi: "3.1.0",
        info: API_INFO,
        tags: API_TAGS,
        components: {
          securitySchemes: {
            session: {
              type: "apiKey",
              in: "cookie",
              name: "cs_bank_x_session",
              description:
                "The officer's session cookie, set by POST /api/auth/sign-in; its name carries the bank's ID. " +
                "A request that is not a GET must also send `x-csrf-token` (from GET /api/me).",
            },
            loanSystemKey: { type: "http", scheme: "bearer", description: "The bank's own loan system." },
          },
        },
      },
      transform: jsonSchemaTransform,
    });
  },
  { name: "openapi" },
);
