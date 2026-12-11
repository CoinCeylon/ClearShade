import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import { createAudit } from "../src/audit.js";
import { verifyPassword } from "../src/auth/passwords.js";
import { DEFAULT_OFFICERS, seedOfficer } from "../src/auth/seed.js";
import { bankEnv, failureCode, option, UsageError } from "../src/cli/env.js";
import { BANK_IDS } from "../src/config.js";
import { oneTimeKeyHash } from "../src/keys/derive.js";
import { initOneTimeRoot, isGitIgnored, KeysInitError } from "../src/keys/init.js";
import { createScrubber } from "../src/scrubber.js";
import { SECRET_FILES } from "../src/secrets.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";

/**
 * TEST VALUE: what stands in for the system's random source, so that no test generates a key.
 * 32 bytes of 0x01, the same root derive.test.ts pins key hashes for.
 */
const FIXED_ROOT = Buffer.alloc(32, 1);
const fixedRandom = (bytes: number) => FIXED_ROOT.subarray(0, bytes);

describe("keys:init", () => {
  const newDir = () => join(mkdtempSync(join(tmpdir(), "bank-node-keys-")), "bank-a");
  const ignored = () => true;

  it("writes the one-time root as 64 hexadecimal characters, readable by its owner only", async () => {
    const secretsDir = newDir();

    const path = initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored });

    expect(path).toBe(join(secretsDir, SECRET_FILES.oneTimeRoot));
    expect(readFileSync(path, "utf8")).toBe(`${"01".repeat(32)}\n`);
    if (process.platform !== "win32") {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(secretsDir).mode & 0o077).toBe(0);
    }
    // It is the root the node derives from.
    expect(
      await oneTimeKeyHash(Uint8Array.from(Buffer.from(readFileSync(path, "utf8").trim(), "hex")), 0),
    ).toBe("d2cfa863c262bde885504f2f340de0004654fbff251488ba5fabb229");
  });

  it("never overwrites: a second run leaves the first root as it is", () => {
    const secretsDir = newDir();
    const path = initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored });

    const other = (bytes: number) => Buffer.alloc(bytes, 2);
    expect(() => initOneTimeRoot({ secretsDir, random: other, isIgnored: ignored })).toThrow(KeysInitError);
    expect(() => initOneTimeRoot({ secretsDir, random: other, isIgnored: ignored })).toThrow(
      "already exists and was left as it is",
    );

    expect(readFileSync(path, "utf8")).toBe(`${"01".repeat(32)}\n`);
  });

  it("does not overwrite a file of any content, even an empty one", () => {
    const secretsDir = newDir();
    initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored });
    const path = join(secretsDir, SECRET_FILES.oneTimeRoot);
    writeFileSync(path, "");
    expect(() => initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored })).toThrow(
      "already exists",
    );
    expect(readFileSync(path, "utf8")).toBe("");
  });

  it("writes nothing where git would not ignore the file", () => {
    const secretsDir = newDir();
    expect(() => initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: () => false })).toThrow(
      "is not ignored by git. Nothing was written",
    );
    expect(existsSync(secretsDir)).toBe(false);
  });

  it("refuses a random source that does not give 32 bytes", () => {
    const secretsDir = newDir();
    expect(() =>
      initOneTimeRoot({ secretsDir, random: () => Buffer.alloc(16, 1), isIgnored: ignored }),
    ).toThrow("did not give 32 bytes");
    expect(existsSync(join(secretsDir, SECRET_FILES.oneTimeRoot))).toBe(false);
  });

  it("never puts the root in an error", () => {
    const secretsDir = newDir();
    initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored });
    try {
      initOneTimeRoot({ secretsDir, random: fixedRandom, isIgnored: ignored });
      throw new Error("not refused");
    } catch (error) {
      expect(String(error)).not.toContain("01".repeat(32));
    }
  });

  it("knows what git ignores: .keys/ in this repository is, a source file and a folder outside are not", () => {
    const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    // Paths only: nothing is read or written under .keys/.
    expect(isGitIgnored(join(root, ".keys", "bank-a", SECRET_FILES.oneTimeRoot))).toBe(true);
    expect(isGitIgnored(join(root, "apps", "bank-node", "src", "config.ts"))).toBe(false);
    expect(isGitIgnored(join(root, "apps", "bank-node", "src", "not-written-yet.ts"))).toBe(false);
    expect(isGitIgnored(join(newDir(), SECRET_FILES.oneTimeRoot))).toBe(false);
  });
});

describe("a command's settings", () => {
  const appDir = mkdtempSync(join(tmpdir(), "bank-node-env-"));
  writeFileSync(
    join(appDir, ".env.bank-b"),
    "BANK_ID=bank-b\nSECRETS_DIR=../../.keys/bank-b\n# a comment\nPORT=4102\n",
  );

  it("reads the bank's file when --bank is given, with the caller's environment on top", () => {
    expect(bankEnv(["--bank", "b"], { PORT: "5000", OTHER: "kept" }, appDir)).toEqual({
      BANK_ID: "bank-b",
      SECRETS_DIR: "../../.keys/bank-b",
      PORT: "5000",
      OTHER: "kept",
    });
  });

  it("uses the environment alone without --bank", () => {
    const env = { BANK_ID: "bank-a" };
    expect(bankEnv([], env, appDir)).toBe(env);
    expect(bankEnv(["--email", "x@y.test"], env, appDir)).toBe(env);
  });

  it("refuses a bank that is not a, b or c, and a file that is not there", () => {
    expect(() => bankEnv(["--bank", "d"], {}, appDir)).toThrow("--bank is a, b or c");
    expect(() => bankEnv(["--bank", "../x"], {}, appDir)).toThrow(UsageError);
    expect(() => bankEnv(["--bank", "a"], {}, appDir)).toThrow(".env.bank-a does not exist");
    expect(() => bankEnv(["--bank"], {}, appDir)).toThrow("--bank needs a value");
    expect(() => bankEnv(["--bank", "--email"], {}, appDir)).toThrow("--bank needs a value");
  });

  it("reads an option's value", () => {
    expect(option(["--email", "a@b.test", "--role", "officer"], "role")).toBe("officer");
    expect(option(["--email", "a@b.test"], "role")).toBeUndefined();
  });

  it("prints a failure's code or class, never its message", () => {
    const withUrl = Object.assign(new Error("connect to postgres://bank_a:password@host failed"), {
      code: "ECONNREFUSED",
    });
    expect(failureCode(withUrl)).toBe("ECONNREFUSED");
    expect(failureCode(new TypeError("holds postgres://bank_a:password@host"))).toBe("TypeError");
    expect(failureCode({ code: 42 })).toBe("error");
    expect(failureCode("text")).toBe("error");
    expect(failureCode(null)).toBe("error");
  });
});

describeWithDatabase("seed", () => {
  const testDatabase = useTestDatabase("seed");
  let database: TestDatabase;
  beforeAll(() => {
    database = testDatabase();
  });

  /** TEST VALUE: stands in for the generated password. */
  const PASSWORD = "test-only-seeded-password";
  const deps = () => ({ db: database.db, audit: createAudit(database.db, createScrubber()) });
  const officers = async () =>
    (
      await database.pool.query<{ email: string; name: string; role: string; password_hash: string }>(
        "select email, name, role, password_hash from officers order by email",
      )
    ).rows;

  it("has one default officer per bank, at an address that receives no mail", () => {
    expect(Object.keys(DEFAULT_OFFICERS)).toEqual([...BANK_IDS]);
    for (const bank of BANK_IDS) {
      expect(DEFAULT_OFFICERS[bank].email).toBe(`officer@${bank}.clearshade.test`);
      expect(DEFAULT_OFFICERS[bank].role).toBe("approver");
    }
  });

  it("creates the officer, returns the password once, and stores only its argon2id hash", async () => {
    const result = await seedOfficer(deps(), DEFAULT_OFFICERS["bank-a"], () => PASSWORD);

    expect(result).toEqual({ created: true, email: "officer@bank-a.clearshade.test", password: PASSWORD });
    const [officer] = await officers();
    expect(officer).toMatchObject({
      email: "officer@bank-a.clearshade.test",
      name: "Bank A officer",
      role: "approver",
    });
    expect(officer?.password_hash).toMatch(/^\$argon2id\$/);
    expect(officer?.password_hash).not.toContain(PASSWORD);
    await expect(verifyPassword(officer?.password_hash ?? "", PASSWORD)).resolves.toBe(true);
  });

  it("changes nothing on a second run, and gives no password back", async () => {
    const [before] = await officers();

    const again = await seedOfficer(
      deps(),
      { ...DEFAULT_OFFICERS["bank-a"], email: "Officer@Bank-A.ClearShade.Test" },
      () => "another-test-only-password",
    );

    expect(again).toEqual({ created: false, email: "officer@bank-a.clearshade.test" });
    expect(await officers()).toEqual([before]);
    await expect(verifyPassword(before?.password_hash ?? "", PASSWORD)).resolves.toBe(true);
  });

  it("writes an audit row for the new officer, without the password", async () => {
    const rows = await database.pool.query<{ row: string; actor: string; detail: unknown }>(
      "select row_to_json(audit_log)::text as row, actor, detail from audit_log where action = 'officer.create'",
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ actor: "system", detail: { role: "approver" } });
    expect(rows.rows[0]?.row).not.toContain(PASSWORD);
  });

  it("refuses a generated password that is too short, and creates nobody", async () => {
    await expect(
      seedOfficer(
        deps(),
        { email: "short@bank-a.clearshade.test", name: "Short", role: "officer" },
        () => "short",
      ),
    ).rejects.toThrow("at least 16 characters");
    expect((await officers()).map((officer) => officer.email)).toEqual(["officer@bank-a.clearshade.test"]);
  });

  it("creates nobody when the audit row cannot be written", async () => {
    await expect(
      seedOfficer(
        { db: database.db, audit: () => Promise.reject(new Error("audit is down")) },
        { email: "unaudited@bank-a.clearshade.test", name: "Unaudited", role: "officer" },
        () => PASSWORD,
      ),
    ).rejects.toThrow("audit is down");
    expect((await officers()).map((officer) => officer.email)).toEqual(["officer@bank-a.clearshade.test"]);
  });
});
