import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { App } from "../src/app.js";
import { users } from "../src/db/schema.js";
import { runMaintenance } from "../src/maintenance.js";
import { authApp, call, EMAIL, seededDatabase, type AuthApp, type Seeded } from "./auth/harness.js";
import { findTestDatabase } from "./db/harness.js";
import { expectProblem, noDatabase, testApp } from "./helpers.js";

const found = await findTestDatabase();

/** Values that stand for what a query can carry: none of them may reach a log line. */
const MARKER = "RECOGNISABLE-VALUE-0001";
const MARKER_HASH = `$argon2id$v=19$m=19456,t=2,p=1$${MARKER}$hash`;

describe.skipIf(!found.ok)("database errors in the log", () => {
  let seeded: Seeded;
  let api: AuthApp;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });
  afterEach(async () => {
    await app?.close();
  });

  async function start() {
    api = await authApp(seeded);
    app = api.app;
    const { db } = seeded;
    // An email that exists already: the insert fails on the unique key, with every value in its parameters.
    app.post("/test/duplicate-user", async () => {
      await db.insert(users).values({ email: EMAIL.carrier, passwordHash: MARKER_HASH, displayName: MARKER });
      return { stored: true };
    });
    // A row the database refuses: PostgreSQL's error then quotes the whole failing row.
    app.post("/test/refused-row", async () => {
      await db.insert(users).values({
        email: `${MARKER.toLowerCase()}@demo.clearshade.test`,
        passwordHash: `not-a-hash-${MARKER}`,
        displayName: MARKER,
      });
      return { stored: true };
    });
  }

  const failures = () => api.logs.records().filter((line) => line.msg === "request failed");

  it("logs a failed query by class, code, constraint and table, and never by message or parameters", async () => {
    await start();
    const response = await call(app, { method: "POST", url: "/test/duplicate-user" });
    // The caller gets the plain 500, with nothing of the query in it.
    const problem = expectProblem(response, 500, "internal-error");
    expect(response.body).not.toContain(MARKER);
    expect(response.body).not.toMatch(/insert|users_email_key|demo\.clearshade\.test/);

    const [line, ...more] = failures();
    expect(more).toEqual([]);
    expect(line).toMatchObject({
      level: 50,
      requestId: problem.requestId,
      err: {
        type: "DrizzleQueryError",
        database: true,
        cause: { database: true, code: "23505", constraint: "users_email_key", table: "users" },
      },
    });
    const err = line?.err as { message?: string; stack?: string; cause?: { message?: string } };
    expect(err.message).toBeUndefined();
    expect(err.cause?.message).toBeUndefined();
    expect(err.stack).toMatch(/^\s+at /);

    // Nothing the query carried is anywhere in the log: not the values, not the text, not the key PostgreSQL quotes.
    const everything = api.logs.text;
    expect(everything).not.toContain(MARKER);
    expect(everything).not.toContain(EMAIL.carrier);
    expect(everything).not.toMatch(/argon2|insert into|Failed query|params|already exists|Key \(/i);
  });

  it("keeps the failing row PostgreSQL quotes out of the log too", async () => {
    await start();
    expectProblem(await call(app, { method: "POST", url: "/test/refused-row" }), 500, "internal-error");
    const [line] = failures();
    expect(line).toMatchObject({
      err: { cause: { code: "23514", constraint: "users_password_hash_argon2id", table: "users" } },
    });
    expect(api.logs.text).not.toContain(MARKER);
    expect(api.logs.text.toLowerCase()).not.toContain(MARKER.toLowerCase());
    expect(api.logs.text).not.toMatch(/Failing row|not-a-hash/);
  });

  it("logs the housekeeping's database errors the same way", async () => {
    await start();
    // The housekeeping run against a database that refuses it: the error must be loggable without its query.
    const broken = { delete: seeded.db.delete.bind(seeded.db) } as typeof seeded.db;
    await seeded.database.admin.query("alter table idempotency_keys rename to idempotency_keys_gone");
    try {
      const error = await runMaintenance(broken, new Date()).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(Error);
      app.log.error({ err: error }, "housekeeping failed");
    } finally {
      await seeded.database.admin.query("alter table idempotency_keys_gone rename to idempotency_keys");
    }
    const line = api.logs.records().find((record) => record.msg === "housekeeping failed");
    expect(line).toMatchObject({
      err: { type: "DrizzleQueryError", database: true, cause: { code: "42P01" } },
    });
    expect(JSON.stringify(line)).not.toMatch(/delete from|Failed query|idempotency_keys/);
  });
});

describe("other errors in the log", () => {
  it("still have their message and stack, for whoever has to find the fault", async () => {
    const { app, logs } = await testApp({ deps: { db: noDatabase() } });
    app.get("/test/throws", () => {
      throw new Error("an ordinary fault, with words");
    });
    await app.inject({ method: "GET", url: "/test/throws" });
    const line = logs.records().find((record) => record.msg === "request failed");
    expect(line).toMatchObject({ err: { type: "Error", message: "an ordinary fault, with words" } });
    expect((line?.err as { stack: string }).stack).toContain("error-logs.test.ts");
    await app.close();
  });
});
