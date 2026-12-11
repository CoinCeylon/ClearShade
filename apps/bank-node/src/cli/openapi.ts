/*
 * pnpm --filter @clearshade/bank-node openapi
 *
 * Writes apps/bank-node/openapi.json: the OpenAPI 3.1 document of every route the node can
 * have (the loan-booking API and the demo faucet included). It builds the app with nothing
 * behind it: no database, no chain, no secret file is read.
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import type { ConsoleDeps } from "../console/context.js";
import { createScrubber } from "../scrubber.js";
import { APP_DIR } from "./env.js";

/** Stands for everything a route would call. Building the document calls none of it. */
const never = <T>(): T =>
  new Proxy({}, { get: () => () => Promise.reject(new Error("the document builder calls nothing")) }) as T;

/** The document, as an object. */
export async function openApiDocument(): Promise<unknown> {
  // Placeholder settings: enough for the app to register every route. None is a secret.
  const config = loadConfig({
    NODE_ENV: "test",
    LOG_LEVEL: "fatal",
    BANK_ID: "bank-c",
    BANK_DISPLAY_NAME: "Bank",
    BANK_ROLES: "lender,importer-bank",
    PORT: "0",
    DATABASE_URL: "postgres://bank:placeholder@127.0.0.1:5432/bank",
    SECRETS_DIR: ".",
    PLATFORM_API_URL: "http://127.0.0.1:4000",
    PLATFORM_API_KEY_FILE: "./none",
    CARDANO_DEPLOYMENT: "./none",
    MIDNIGHT_DEPLOYMENT: "./none",
    MIDNIGHT_NETWORK_ID: "preview",
    PRIVATE_STATE_DIR: ".",
    PRIVATE_STATE_PASSWORD_FILE: "./none",
    WALLET_STATE_DIR: ".",
    CHECKER_PUBLIC_KEY: "00".repeat(32),
    SESSION_SECRET: Buffer.alloc(32).toString("base64"),
    CARDANO_MEMBER_KEY_FILE: "./none",
    DEMO_MODE: "true",
    WEB_ORIGIN: "http://localhost:3000",
  });
  const consoleDeps: ConsoleDeps = {
    bankId: "bank-c",
    saga: { ...never<ConsoleDeps["saga"]>(), clock: Date.now },
    runner: never(),
    keys: never(),
    platform: never(),
    peers: [],
    feedReachable: () => true,
    demoMode: true,
    webOrigin: "http://localhost:3000",
    loanSystemKey: "placeholder-for-the-document-only",
    deposit: { unit: "00".repeat(28), scriptRef: { txHash: "00".repeat(32), outputIndex: 0 } },
  };
  const app = await buildApp(config, {
    pool: { end: () => Promise.resolve() },
    db: never(),
    scrubber: createScrubber(),
    audit: () => Promise.resolve(),
    readiness: { checks: never(), wallet: never() },
    console: consoleDeps,
  });
  await app.ready();
  const document = app.swagger();
  await app.close();
  return document;
}

export const OPENAPI_PATH = resolve(APP_DIR, "openapi.json");

if (process.argv[1]?.endsWith("openapi.ts") || process.argv[1]?.endsWith("openapi.js")) {
  openApiDocument().then(
    (document) => {
      writeFileSync(OPENAPI_PATH, `${JSON.stringify(document, null, 2)}\n`);
      process.stdout.write(`Wrote ${OPENAPI_PATH}\n`);
    },
    (error: unknown) => {
      process.stderr.write(
        `The document was not written: ${error instanceof Error ? error.name : "error"}\n`,
      );
      process.exitCode = 1;
    },
  );
}
