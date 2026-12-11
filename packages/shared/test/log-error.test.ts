import { describe, expect, it } from "vitest";

import { isDatabaseError, serialiseError } from "../src/index.js";

const SECRET = "value-that-must-not-be-logged";

/** PostgreSQL's error as the `pg` driver throws it: the row and the key are in `detail`. */
function postgresError(): Error {
  return Object.assign(
    new Error(`duplicate key value violates unique constraint "users_email_key" ${SECRET}`),
    {
      name: "error",
      severity: "ERROR",
      code: "23505",
      detail: `Key (email)=(${SECRET}) already exists.`,
      where: `SQL statement "${SECRET}"`,
      schema: "public",
      table: "users",
      constraint: "users_email_key",
      routine: "_bt_check_unique",
    },
  );
}

/** The query builder's error around it: the query and every parameter are in the message. */
class DrizzleQueryError extends Error {
  constructor(
    readonly query: string,
    readonly params: unknown[],
    cause: Error,
  ) {
    super(`Failed query: ${query}\nparams: ${params.join(",")}`, { cause });
  }
}

const failedInsert = () =>
  new DrizzleQueryError(
    'insert into "users" ("email", "password_hash") values ($1, $2)',
    [SECRET, `$argon2id$${SECRET}`],
    postgresError(),
  );

describe("serialiseError", () => {
  it("keeps the message and the stack of an ordinary error", () => {
    const error = Object.assign(new TypeError("the handler failed"), {
      code: "ERR_SOMETHING",
      statusCode: 502,
    });
    const logged = serialiseError(error);
    expect(logged).toMatchObject({
      type: "TypeError",
      message: "the handler failed",
      code: "ERR_SOMETHING",
      statusCode: 502,
    });
    expect(logged.stack).toContain("log-error.test.ts");
    expect(logged.database).toBeUndefined();
    // With an ordinary cause, both are written in full.
    const wrapped = serialiseError(new Error("could not finish", { cause: new RangeError("out of range") }));
    expect(wrapped).toMatchObject({
      type: "Error",
      message: "could not finish",
      cause: { type: "RangeError", message: "out of range" },
    });
  });

  it("writes a failed query without its message, its query text or its parameters", () => {
    const logged = serialiseError(failedInsert());
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(JSON.stringify(logged)).not.toMatch(/insert into|Failed query|already exists|argon2|params/);
    expect(logged).toMatchObject({
      type: "DrizzleQueryError",
      database: true,
      cause: { type: "error", database: true, code: "23505", constraint: "users_email_key", table: "users" },
    });
    expect(logged.message).toBeUndefined();
    expect(logged.cause?.message).toBeUndefined();
    // Where it was thrown is still there: the "at …" lines, without the line that holds the message.
    expect(logged.stack).toMatch(/^\s+at /);
    expect(logged.stack).toContain("log-error.test.ts");
    expect(Object.keys(logged).sort()).toEqual(["cause", "database", "stack", "type"]);
    expect(Object.keys(logged.cause ?? {}).sort()).toEqual([
      "code",
      "constraint",
      "database",
      "stack",
      "table",
      "type",
    ]);
  });

  it("goes quiet for the whole chain when a database error is anywhere in it", () => {
    // A wrapper that repeats its cause's message, as wrappers do.
    const inner = failedInsert();
    const outer = new Error(`could not store the user: ${inner.message}`, { cause: inner });
    const logged = serialiseError(new Error("request failed", { cause: outer }));
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(logged).toMatchObject({
      type: "Error",
      cause: { type: "Error", cause: { type: "DrizzleQueryError", cause: { code: "23505" } } },
    });
    expect(logged.message).toBeUndefined();
    expect(logged.database).toBeUndefined();
  });

  it("knows a database error by its class, by what it carries, or by PostgreSQL's fields", () => {
    expect(isDatabaseError(postgresError())).toBe(true);
    expect(isDatabaseError(failedInsert())).toBe(true);
    expect(isDatabaseError(Object.assign(new Error("x"), { name: "DatabaseError" }))).toBe(true);
    expect(isDatabaseError(Object.assign(new Error("x"), { query: "select 1" }))).toBe(true);
    expect(isDatabaseError(Object.assign(new Error("x"), { detail: "Failing row contains (…)" }))).toBe(true);
    expect(isDatabaseError(new Error("x"))).toBe(false);
    // A refused connection is the network's error: its message names an address, not a row.
    expect(
      isDatabaseError(
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
      ),
    ).toBe(false);
    expect(isDatabaseError("a string")).toBe(false);
    expect(isDatabaseError(undefined)).toBe(false);
  });

  it("leaves out a code, constraint or table that is not a plain name", () => {
    const odd = Object.assign(postgresError(), {
      constraint: `x"; ${SECRET}`,
      table: 5,
      code: "23505",
      column: "email",
    });
    const logged = serialiseError(odd);
    expect(logged).toMatchObject({ code: "23505", column: "email" });
    expect(logged.constraint).toBeUndefined();
    expect(logged.table).toBeUndefined();
    expect(serialiseError(Object.assign(new Error("x"), { code: `a b ${SECRET}` })).code).toBeUndefined();
    expect(serialiseError(Object.assign(new Error("x"), { code: 42 })).code).toBeUndefined();
  });

  it("does not write out a thrown value that is not an error, and survives a cause that loops", () => {
    for (const thrown of [SECRET, { password: SECRET }, 42, null, undefined])
      expect(JSON.stringify(serialiseError(thrown)), typeof thrown).not.toContain(SECRET);
    expect(serialiseError("text")).toEqual({
      type: "string",
      message: "a value that is not an error was thrown",
    });

    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(serialiseError(a)).toMatchObject({ message: "a", cause: { message: "b" } });
    // A long chain is followed only so far.
    let deep = new Error("0");
    for (let level = 1; level < 20; level += 1) deep = new Error(String(level), { cause: deep });
    let depth = 0;
    for (let logged = serialiseError(deep).cause; logged !== undefined; logged = logged.cause) depth += 1;
    expect(depth).toBe(5);
  });
});
