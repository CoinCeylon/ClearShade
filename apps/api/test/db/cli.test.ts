import { describe, expect, it } from "vitest";

import { databaseErrorCode, requireDatabaseUrl, ScriptConfigError } from "../../src/db/cli.js";

describe("the database scripts' configuration", () => {
  it("reads a postgres URL from the variable it is asked for", () => {
    const url = "postgres://clearshade_owner:placeholder@127.0.0.1:5432/clearshade";
    expect(requireDatabaseUrl("DATABASE_MIGRATION_URL", { DATABASE_MIGRATION_URL: url })).toBe(url);
    expect(
      requireDatabaseUrl("DATABASE_URL", { DATABASE_URL: url.replace("postgres:", "postgresql:") }),
    ).toMatch(/^postgresql:/);
  });

  it("stops with the variable's name, and never its value, when it is missing or wrong", () => {
    const attempt = (env: Record<string, string | undefined>) => {
      try {
        requireDatabaseUrl("DATABASE_MIGRATION_URL", env);
      } catch (error) {
        return error;
      }
      return undefined;
    };
    for (const env of [{}, { DATABASE_MIGRATION_URL: "" }, { DATABASE_URL: "postgres://a:b@c/d" }]) {
      const error = attempt(env);
      expect(error).toBeInstanceOf(ScriptConfigError);
      expect((error as Error).message).toBe("DATABASE_MIGRATION_URL is not set. See .env.example.");
    }
    const wrong = attempt({ DATABASE_MIGRATION_URL: "mysql://root:VALUE-NOT-TO-PRINT@127.0.0.1/x" });
    expect(wrong).toBeInstanceOf(ScriptConfigError);
    expect((wrong as Error).message).toBe(
      "DATABASE_MIGRATION_URL is not a postgres:// URL. See .env.example.",
    );
  });

  it("finds the database's error code, also when a library has wrapped the error", () => {
    const refused = Object.assign(new Error('password authentication failed for user "x"'), {
      code: "28P01",
    });
    expect(databaseErrorCode(refused)).toBe("28P01");
    expect(databaseErrorCode(new Error("Failed query: insert …", { cause: refused }))).toBe("28P01");
    expect(databaseErrorCode(new Error("no code here"))).toBeUndefined();
    expect(databaseErrorCode("a string")).toBeUndefined();
    expect(databaseErrorCode(Object.assign(new Error("numeric"), { code: 5 }))).toBeUndefined();
  });
});
