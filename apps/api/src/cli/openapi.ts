/*
 * pnpm --filter @clearshade/api openapi
 *
 * Writes docs/openapi/platform.json: the OpenAPI 3.1 document of every route. It builds the app
 * with nothing behind it, so no database is contacted and no secret is read.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildApp } from "../app.js";
import type { Db } from "../db/client.js";
import { loadConfig } from "../config.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const OUT = resolve(ROOT, "docs/openapi/platform.json");

const never = <T>(): T =>
  new Proxy(
    {},
    { get: () => () => Promise.reject(new Error("building the OpenAPI document called the database")) },
  ) as T;

const config = loadConfig({
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  DATABASE_URL: "postgres://clearshade_app:placeholder@127.0.0.1:5432/clearshade_test",
  WEB_ORIGIN: "http://localhost:3000",
  KOIOS_URL: "https://preprod.koios.rest/api/v1",
  PROOF_SERVER_URL: "http://127.0.0.1:6300",
  MIDNIGHT_INDEXER_URL: "http://127.0.0.1:8088/api/v4/graphql",
  SESSION_SECRET: Buffer.alloc(32, 1).toString("base64"),
});

const app = await buildApp(config, {
  pool: { query: () => Promise.resolve({ rows: [] }), end: () => Promise.resolve() },
  db: never<Db>(),
  readiness: {
    database: () => Promise.resolve(),
    koios: () => Promise.resolve(),
    proofServer: () => Promise.resolve(),
    midnightIndexer: () => Promise.resolve(),
  },
});

const response = await app.inject({ method: "GET", url: "/docs/json" });
if (response.statusCode !== 200) {
  process.stderr.write(`${response.body}\n`);
  process.exitCode = 1;
} else {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(response.json(), null, 2)}\n`);
  process.stdout.write(`Wrote ${OUT}\n`);
}
await app.close();
