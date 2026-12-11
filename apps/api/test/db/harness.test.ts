import { describe, expect, it } from "vitest";

import { findTestDatabase } from "./harness.js";

/** Nothing listens on port 1, so a connection there is refused at once. */
const UNREACHABLE = "postgres://postgres:placeholder@127.0.0.1:1/clearshade_test";

async function find(env: Record<string, string | undefined>) {
  const lines: string[] = [];
  const found = await findTestDatabase(env, (line) => lines.push(line));
  return { found, lines };
}

describe("finding a database for the tests", () => {
  it("skips, and says why, when no database is given or reachable", async () => {
    for (const [env, reason] of [
      [{}, "DATABASE_URL is not set"],
      [{ DATABASE_URL: "" }, "DATABASE_URL is not set"],
      [{ DATABASE_URL: "not a url" }, "DATABASE_URL is not a URL"],
      [{ DATABASE_URL: UNREACHABLE }, "no database is reachable at DATABASE_URL (ECONNREFUSED)"],
      [{ DATABASE_URL: UNREACHABLE, CI: "false" }, "no database is reachable at DATABASE_URL (ECONNREFUSED)"],
    ] as const) {
      const { found, lines } = await find(env);
      expect(found).toEqual({ ok: false, reason });
      expect(lines).toEqual([`[@clearshade/api] SKIPPED database tests: ${reason}. See apps/api/README.md.`]);
    }
  });

  it("never touches a database whose name does not end in _test", async () => {
    // The same unreachable server: had a connection been tried, the reason would be ECONNREFUSED.
    for (const name of ["clearshade", "postgres", "clearshade_test_copy", "test", ""]) {
      const { found } = await find({ DATABASE_URL: UNREACHABLE.replace("clearshade_test", name) });
      expect(found, name).toEqual({
        ok: false,
        reason: "DATABASE_URL does not name a database ending in _test",
      });
    }
  });

  it("fails on CI where it would skip elsewhere, so the tests cannot be left out there", async () => {
    for (const env of [
      { CI: "true" },
      { CI: "1", DATABASE_URL: "" },
      { CI: "true", DATABASE_URL: UNREACHABLE },
      { CI: "true", DATABASE_URL: UNREACHABLE.replace("clearshade_test", "clearshade") },
    ]) {
      const lines: string[] = [];
      await expect(findTestDatabase(env, (line) => lines.push(line))).rejects.toThrow(
        /^database tests: .*\. On CI the database tests must run\.$/,
      );
      expect(lines).toEqual([]);
    }
  });

  it("does not put the connection string in what it reports", async () => {
    const { lines } = await find({ DATABASE_URL: UNREACHABLE });
    expect(lines.join("\n")).not.toMatch(/placeholder|postgres:\/\//);
    await expect(
      findTestDatabase({ CI: "true", DATABASE_URL: UNREACHABLE }, () => undefined),
    ).rejects.not.toThrow(/placeholder|postgres:\/\//);
  });
});
