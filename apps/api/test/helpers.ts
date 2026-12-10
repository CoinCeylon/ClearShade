import { PROBLEM_TYPES, ProblemDetails, type ProblemSlug } from "@clearshade/shared";
import { expect } from "vitest";

import { buildApp, type App, type AppDeps } from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import type { ReadinessChecks } from "../src/plugins/health.js";

/** A complete, valid environment. Every address points at this machine; nothing is ever called. */
export const VALID_ENV: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "info",
  DATABASE_URL: "postgres://clearshade_app:placeholder@127.0.0.1:5432/clearshade_test",
  WEB_ORIGIN: "http://localhost:3000",
  KOIOS_URL: "https://preprod.koios.rest/api/v1",
  PROOF_SERVER_URL: "http://127.0.0.1:6300",
  MIDNIGHT_INDEXER_URL: "http://127.0.0.1:8088/api/v4/graphql",
  // 32 bytes of 0x01: a fixed, obviously fake secret, made here so that no secret is written down.
  SESSION_SECRET: Buffer.alloc(32, 1).toString("base64"),
};

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ ...VALID_ENV, ...overrides });
}

export const passingChecks = (): ReadinessChecks => ({
  database: () => Promise.resolve(),
  koios: () => Promise.resolve(),
  proofServer: () => Promise.resolve(),
  midnightIndexer: () => Promise.resolve(),
});

/** For tests that never reach the database: any use of it is an error that names the cause. */
export function noDatabase(): Db {
  return new Proxy({} as Db, {
    get: (_target, property) => {
      throw new Error(`this test has no database, but db.${String(property)} was used`);
    },
  });
}

/** Collects the log lines an app writes, as text and as parsed JSON. */
export class LogCapture {
  readonly lines: string[] = [];

  write(line: string): void {
    this.lines.push(line);
  }

  get text(): string {
    return this.lines.join("");
  }

  records(): Record<string, unknown>[] {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

export type TestApp = { app: App; logs: LogCapture; poolEnded: () => number };

/** An app with fake dependencies. Add test routes to `app` before the first request. */
export async function testApp(
  options: { env?: Record<string, string>; deps?: Partial<AppDeps> } = {},
): Promise<TestApp> {
  const logs = new LogCapture();
  let ended = 0;
  const app = await buildApp(testConfig(options.env), {
    pool: {
      query: () => Promise.resolve({ rows: [] }),
      end: () => {
        ended += 1;
        return Promise.resolve();
      },
    },
    db: noDatabase(),
    readiness: passingChecks(),
    logStream: logs,
    ...options.deps,
  });
  return { app, logs, poolEnded: () => ended };
}

type Answer = { statusCode: number; headers: Record<string, unknown>; body: string };

/**
 * Checks that a response is a problem document of the given type: the content type, the shared
 * schema (strict, so no extra member), the status, `instance`, and the request ID in both places.
 */
export function expectProblem(response: Answer, status: number, slug: ProblemSlug): ProblemDetails {
  expect(response.statusCode).toBe(status);
  expect(response.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
  const problem = ProblemDetails.parse(JSON.parse(response.body));
  expect(problem.type).toBe(PROBLEM_TYPES[slug]);
  expect(problem.status).toBe(status);
  expect(problem.instance).toMatch(/^\//);
  expect(problem.requestId).toBeTruthy();
  expect(response.headers["x-request-id"]).toBe(problem.requestId);
  return problem;
}
