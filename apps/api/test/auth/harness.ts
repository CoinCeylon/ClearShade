/*
 * An API with a real database behind it, for the authentication tests: migrated, seeded with the
 * demo organisations, users and API keys, with a clock the test can move and a fixed source of
 * "random" bytes (so no real token or key is ever made).
 */
import type { InjectOptions } from "fastify";

import { buildApp, type App, type AppDeps } from "../../src/app.js";
import { CSRF_HEADER } from "../../src/auth/csrf.js";
import { SESSION_COOKIE } from "../../src/auth/sessions.js";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import { seed } from "../../src/db/seed.js";
import { createTestDatabase, fixedBytes, type TestDatabase } from "../db/harness.js";
import { LogCapture, passingChecks, testConfig, VALID_ENV } from "../helpers.js";

/** Made up for these tests. The password of nothing. */
export const PASSWORD = "fake-demo-password-for-tests";
export const WEB = VALID_ENV.WEB_ORIGIN ?? "";
export const START = new Date("2026-12-10T08:00:00.000Z");

export const EMAIL = {
  carrier: "carrier@demo.clearshade.test",
  exporter: "exporter@demo.clearshade.test",
  importer: "importer@demo.clearshade.test",
  admin: "admin@demo.clearshade.test",
} as const;

export type Seeded = {
  database: TestDatabase;
  db: Db;
  /** The seeded API keys, by "organisation/name". Made from fixed bytes: keys to nothing. */
  keys: Record<string, string>;
};

/** A fresh database, migrated and seeded. One per test file. */
export async function seededDatabase(url: string): Promise<Seeded> {
  const database = await createTestDatabase(url);
  await runMigrations(database.owner);
  const db = createDb(database.app);
  const lines: string[] = [];
  await seed(db, { demoPassword: PASSWORD, random: fixedBytes(), print: (line) => lines.push(line) });
  const keys: Record<string, string> = {};
  for (const line of lines) {
    const found = /^API key (\S+): created, shown once: (\S+)$/.exec(line);
    if (found?.[1] !== undefined && found[2] !== undefined) keys[found[1]] = found[2];
  }
  return { database, db, keys };
}

export type AuthApp = {
  app: App;
  logs: LogCapture;
  /** Moves the clock the API reads. */
  advance(ms: number): void;
  now(): Date;
};

let appCount = 0;

/** An API on the seeded database. Each one has its own rate-limit counters and its own clock. */
export async function authApp(
  seeded: Seeded,
  options: {
    env?: Record<string, string>;
    random?: (size: number) => Uint8Array;
    /** Dependencies of later issues (the document files, the check queue). */
    deps?: Partial<AppDeps>;
  } = {},
): Promise<AuthApp> {
  const logs = new LogCapture();
  let now = START.getTime();
  appCount += 1;
  const app = await buildApp(testConfig({ LOG_LEVEL: "trace", ...options.env }), {
    pool: { query: (text) => seeded.database.app.query(text), end: () => Promise.resolve() },
    db: seeded.db,
    readiness: passingChecks(),
    logStream: logs,
    now: () => new Date(now),
    // A different stream of bytes for each app, so that two apps never make the same token.
    random: options.random ?? offsetBytes(appCount),
    ...options.deps,
  });
  return { app, logs, advance: (ms) => (now += ms), now: () => new Date(now) };
}

/** Fixed bytes that differ from app to app and from call to call. For tests only. */
function offsetBytes(offset: number): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from(
      { length: size },
      (_unused, index) => (offset * 53 + call * 29 + index * 7 + 3) % 256,
    );
  };
}

let addressCount = 0;
/** A new client address, so that one test's requests do not use up another's rate limit. */
export function freshAddress(): string {
  addressCount += 1;
  return `10.${Math.floor(addressCount / 65_536) % 256}.${Math.floor(addressCount / 256) % 256}.${addressCount % 256}`;
}

type Answer = Awaited<ReturnType<App["inject"]>>;

/** The session cookie a response sets, with its attributes, or undefined. */
export function sessionCookie(response: Answer): SetCookie | undefined {
  return (response.cookies as SetCookie[]).find((cookie) => cookie.name === SESSION_COOKIE);
}

export type SetCookie = {
  name: string;
  value: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
};

export type SignedIn = {
  /** The Cookie header to send. */
  cookie: string;
  token: string;
  csrf: string;
  /** Headers for a request that changes something, as the web app sends them. */
  headers: Record<string, string>;
  address: string;
  session: {
    user: { id: string; email: string };
    organisation: { id: string; name: string };
    role: string;
    orgAdmin: boolean;
  };
};

/** Signs in as a seeded user, the way the web app does, and reads the session. */
export async function signIn(app: App, email: string, password: string = PASSWORD): Promise<SignedIn> {
  const address = freshAddress();
  const response = await app.inject({
    method: "POST",
    url: "/v1/auth/sign-in",
    headers: { origin: WEB },
    payload: { email, password },
    remoteAddress: address,
  });
  if (response.statusCode !== 204)
    throw new Error(`sign-in as ${email} answered ${response.statusCode}: ${response.body}`);
  const token = sessionCookie(response)?.value ?? "";
  const cookie = `${SESSION_COOKIE}=${token}`;
  const session = await app.inject({
    method: "GET",
    url: "/v1/auth/session",
    headers: { cookie },
    remoteAddress: address,
  });
  if (session.statusCode !== 200) throw new Error(`session answered ${session.statusCode}: ${session.body}`);
  const body = session.json<SignedIn["session"] & { csrfToken: string }>();
  return {
    cookie,
    token,
    csrf: body.csrfToken,
    headers: { cookie, origin: WEB, [CSRF_HEADER]: body.csrfToken },
    address,
    session: body,
  };
}

/** `app.inject` from a fresh address. */
export function call(app: App, options: InjectOptions): Promise<Answer> {
  return app.inject({ remoteAddress: freshAddress(), ...options });
}

export const bearer = (key: string | undefined) => ({ authorization: `Bearer ${key ?? ""}` });

/** The audit rows written so far, oldest first. */
export async function auditRows(seeded: Seeded) {
  const { rows } = await seeded.database.admin.query<{
    action: string;
    outcome: string;
    actor_type: string;
    actor_id: string | null;
    organisation_id: string | null;
    target_type: string | null;
    target_id: string | null;
    request_id: string | null;
    details: Record<string, unknown>;
  }>(
    "select action, outcome, actor_type, actor_id, organisation_id, target_type, target_id, request_id, details from audit_log order by id",
  );
  return rows;
}
