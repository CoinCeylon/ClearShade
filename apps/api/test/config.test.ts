import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CONFIG_KEYS, ConfigError, loadConfig } from "../src/config.js";
import { VALID_ENV } from "./helpers.js";

const API_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENV_EXAMPLE = fileURLToPath(new URL("../../../.env.example", import.meta.url));

function refusal(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("loadConfig accepted the environment");
}

describe("loadConfig", () => {
  it("accepts a complete environment and applies the defaults", () => {
    const config = loadConfig(VALID_ENV);
    expect(config.API_HOST).toBe("127.0.0.1");
    expect(config.API_PORT).toBe(4000);
    expect(config.DEMO_MODE).toBe(false);
    expect(config.KOIOS_API_TOKEN).toBeUndefined();
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("config_refuses_missing_env", () => {
    for (const name of [
      "NODE_ENV",
      "DATABASE_URL",
      "WEB_ORIGIN",
      "PROOF_SERVER_URL",
      "MIDNIGHT_INDEXER_URL",
      "SESSION_SECRET",
    ]) {
      const error = refusal({ ...VALID_ENV, [name]: undefined });
      expect(error.missing, name).toEqual([name]);
      expect(error.invalid, name).toEqual([]);
      expect(error.message, name).toContain(`${name}: missing`);
    }
    expect(refusal({}).missing).toEqual([
      "DATABASE_URL",
      "MIDNIGHT_INDEXER_URL",
      "NODE_ENV",
      "PROOF_SERVER_URL",
      "SESSION_SECRET",
      "WEB_ORIGIN",
    ]);
  });

  it("treats an empty value as missing", () => {
    expect(refusal({ ...VALID_ENV, DATABASE_URL: "" }).missing).toEqual(["DATABASE_URL"]);
    // As .env.example has it: an optional variable left empty.
    expect(loadConfig({ ...VALID_ENV, KOIOS_API_TOKEN: "" }).KOIOS_API_TOKEN).toBeUndefined();
  });

  it("config_refuses_mainnet_koios_url", () => {
    for (const url of [
      "https://api.koios.rest/api/v1",
      "https://koios.rest/api/v1",
      // Not https, credentials in the address, a query: none of these is a plain test endpoint.
      "http://preprod.koios.rest/api/v1",
      "https://user:placeholder@preprod.koios.rest/api/v1",
      "https://preprod.koios.rest/api/v1?select=1",
    ]) {
      const error = refusal({ ...VALID_ENV, KOIOS_URL: url });
      expect(error.invalid, url).toEqual(["KOIOS_URL"]);
      expect(error.message).toContain("never mainnet");
    }
    for (const url of ["https://preprod.koios.rest/api/v1/", "http://127.0.0.1:8080/api/v1"])
      expect(loadConfig({ ...VALID_ENV, KOIOS_URL: url }).KOIOS_URL).not.toMatch(/\/$/);
  });

  it("refuses values of the wrong kind, and names each variable", () => {
    const wrong: Record<string, string> = {
      NODE_ENV: "staging",
      API_PORT: "70000",
      LOG_LEVEL: "verbose",
      DATABASE_URL: "mysql://127.0.0.1/clearshade",
      WEB_ORIGIN: "localhost:3000",
      PROOF_SERVER_URL: "ftp://127.0.0.1:6300",
      MIDNIGHT_INDEXER_URL: "not a url",
      DEMO_MODE: "yes",
    };
    for (const [name, value] of Object.entries(wrong))
      expect(refusal({ ...VALID_ENV, [name]: value }).invalid, name).toEqual([name]);
    expect(refusal({ ...VALID_ENV, ...wrong }).invalid).toEqual(Object.keys(wrong).sort());
  });

  it("never puts a value in the error", () => {
    const marker = "VALUE-THAT-MUST-NOT-BE-PRINTED";
    const env = Object.fromEntries(CONFIG_KEYS.map((name) => [name, `${marker}-${name}`]));
    const error = refusal({ ...env, API_HOST: "" });
    expect(error.message).not.toContain(marker);
    expect(JSON.stringify(error)).not.toContain(marker);
    expect(error.invalid.length).toBeGreaterThan(5);
  });

  it("reads DEMO_MODE as written: the string false is false", () => {
    expect(loadConfig({ ...VALID_ENV, DEMO_MODE: "false" }).DEMO_MODE).toBe(false);
    expect(loadConfig({ ...VALID_ENV, DEMO_MODE: "true" }).DEMO_MODE).toBe(true);
  });

  it("keeps WEB_ORIGIN as an origin, without a path or trailing slash", () => {
    expect(loadConfig({ ...VALID_ENV, WEB_ORIGIN: "https://app.clearshade.test/" }).WEB_ORIGIN).toBe(
      "https://app.clearshade.test",
    );
  });

  it("ignores variables it does not know", () => {
    expect(loadConfig({ ...VALID_ENV, SOMETHING_ELSE: "x" })).not.toHaveProperty("SOMETHING_ELSE");
  });

  it("env_example_covers_config_schema", () => {
    const listed = new Set(
      readFileSync(ENV_EXAMPLE, "utf8")
        .split("\n")
        .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
        .filter((name) => name !== undefined),
    );
    const absent = CONFIG_KEYS.filter((name) => !listed.has(name));
    expect(absent).toEqual([]);
  });
});

describe("session settings", () => {
  const bytes = (count: number) => Buffer.alloc(count, 1);

  it("takes SESSION_SECRET as at least 32 bytes in base64 or base64url, and keeps it as bytes", () => {
    for (const value of [
      bytes(32).toString("base64"),
      bytes(32).toString("base64url"),
      bytes(64).toString("base64"),
    ]) {
      const secret = loadConfig({ ...VALID_ENV, SESSION_SECRET: value }).SESSION_SECRET;
      expect(Buffer.isBuffer(secret)).toBe(true);
      expect(secret.length).toBeGreaterThanOrEqual(32);
    }
  });

  it("refuses a SESSION_SECRET that is short, not base64, or still the placeholder", () => {
    for (const value of [
      bytes(31).toString("base64"),
      bytes(16).toString("base64"),
      "<random-32-bytes-base64>",
      "change-me",
      "x".repeat(20),
      "not base64 at all, but long enough to look like something",
    ]) {
      const error = refusal({ ...VALID_ENV, SESSION_SECRET: value });
      expect(error.invalid, value).toEqual(["SESSION_SECRET"]);
      expect(error.message).not.toContain(value);
    }
  });

  it("sends the cookie over HTTPS only, unless told otherwise outside production", () => {
    expect(loadConfig(VALID_ENV).COOKIE_SECURE).toBe(true);
    expect(loadConfig({ ...VALID_ENV, COOKIE_SECURE: "true" }).COOKIE_SECURE).toBe(true);
    for (const NODE_ENV of ["development", "test"])
      expect(loadConfig({ ...VALID_ENV, NODE_ENV, COOKIE_SECURE: "false" }).COOKIE_SECURE).toBe(false);

    const error = refusal({ ...VALID_ENV, NODE_ENV: "production", COOKIE_SECURE: "false" });
    expect(error.invalid).toEqual(["COOKIE_SECURE"]);
    expect(error.message).toContain("true when NODE_ENV is production");
    expect(loadConfig({ ...VALID_ENV, NODE_ENV: "production" }).COOKIE_SECURE).toBe(true);
    expect(refusal({ ...VALID_ENV, COOKIE_SECURE: "no" }).invalid).toEqual(["COOKIE_SECURE"]);
  });
});

describe("custody settings", () => {
  it("starts without the custody master key, and refuses one that is set and wrong", () => {
    const config = loadConfig(VALID_ENV);
    expect(config.CUSTODY_MASTER_KEY).toBeUndefined();
    expect(config.CUSTODY_MASTER_KEY_VERSION).toBe(1);

    // A test value: 32 bytes of 0x4d.
    const key = Buffer.alloc(32, 0x4d).toString("base64");
    const set = loadConfig({ ...VALID_ENV, CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: "2" });
    expect(set.CUSTODY_MASTER_KEY?.length).toBe(32);
    expect(set.CUSTODY_MASTER_KEY_VERSION).toBe(2);

    for (const value of [
      "<random-32-bytes-base64>",
      Buffer.alloc(16, 1).toString("base64"),
      Buffer.alloc(48, 1).toString("base64"),
    ]) {
      const error = refusal({ ...VALID_ENV, CUSTODY_MASTER_KEY: value });
      expect(error.invalid, value).toEqual(["CUSTODY_MASTER_KEY"]);
      expect(error.message).not.toContain(value);
    }
    expect(refusal({ ...VALID_ENV, CUSTODY_MASTER_KEY_VERSION: "0" }).invalid).toEqual([
      "CUSTODY_MASTER_KEY_VERSION",
    ]);
  });
});

describe("server start-up", () => {
  it("exits 1 and names the variable, without printing any value, when DATABASE_URL is missing", () => {
    const marker = "VALUE-THAT-MUST-NOT-BE-PRINTED";
    const rest = Object.fromEntries(Object.entries(VALID_ENV).filter(([name]) => name !== "DATABASE_URL"));
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: API_ROOT,
      // Only what the child needs to run, plus the configuration under test.
      env: { PATH: process.env.PATH, ...rest, WEB_ORIGIN: `http://${marker.toLowerCase()}.test` },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL: missing");
    expect(result.stdout).toBe("");
    const printed = (result.stdout + result.stderr).toLowerCase();
    expect(printed).not.toContain(marker.toLowerCase());
    expect(printed).not.toContain("127.0.0.1");
    // The test starts a real server process, which has to load tsx and the whole app first: several
    // seconds on a CI runner. The limit sits above the child's own 30 seconds.
  }, 40_000);
});
