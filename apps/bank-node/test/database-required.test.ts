import { expect, it } from "vitest";

import { missingDatabaseOnCi } from "./database.js";

// The database suites skip themselves when DATABASE_URL is not set, which is right on a laptop
// with no PostgreSQL. On CI it would mean the audit-log, key-allocation and sign-in tests never
// ran, so there it is a failure. turbo passes both variables to this task (turbo.json here).
it("the database tests are not skipped on CI", () => {
  expect(
    missingDatabaseOnCi(process.env),
    "DATABASE_URL must be set on CI: the database tests would be skipped",
  ).toBe(false);
});

it("only a CI run with no database counts as missing", () => {
  expect(missingDatabaseOnCi({ CI: "true" })).toBe(true);
  expect(missingDatabaseOnCi({ CI: "true", DATABASE_URL: "" })).toBe(true);
  expect(missingDatabaseOnCi({ CI: "true", DATABASE_URL: "postgres://x@127.0.0.1/y" })).toBe(false);
  expect(missingDatabaseOnCi({})).toBe(false);
  expect(missingDatabaseOnCi({ DATABASE_URL: "postgres://x@127.0.0.1/y" })).toBe(false);
});
