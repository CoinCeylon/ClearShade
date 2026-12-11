import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CONFIG_VARIABLES, ConfigError, loadConfig } from "../src/config.js";
import { TEST_SESSION_SECRET, validEnv, writeSecretFiles } from "./helpers.js";

const files = writeSecretFiles({ bankC: true });
const ENV = validEnv(files);

/** The ConfigError a set of variables is refused with. */
function refusal(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("the configuration was accepted");
}

const without = (...names: string[]) =>
  Object.fromEntries(Object.entries(ENV).filter(([name]) => !names.includes(name)));

/** Every variable with no default: leaving any one of them out must stop the node. */
const REQUIRED = [
  "NODE_ENV",
  "BANK_ID",
  "BANK_DISPLAY_NAME",
  "BANK_ROLES",
  "PORT",
  "DATABASE_URL",
  "SECRETS_DIR",
  "PLATFORM_API_URL",
  "PLATFORM_API_KEY_FILE",
  "CARDANO_DEPLOYMENT",
  "MIDNIGHT_DEPLOYMENT",
  "MIDNIGHT_NETWORK_ID",
  "PRIVATE_STATE_DIR",
  "PRIVATE_STATE_PASSWORD_FILE",
  "WALLET_STATE_DIR",
  "CHECKER_PUBLIC_KEY",
  "SESSION_SECRET",
];

describe("config_refuses_missing_variables", () => {
  it("accepts a complete environment", () => {
    const config = loadConfig(ENV);
    expect(config.BANK_ID).toBe("bank-a");
    expect(config.PORT).toBe(0);
    expect(config.HOST).toBe("127.0.0.1");
    expect(config.KOIOS_URL).toBe("https://preprod.koios.rest/api/v1");
    expect(config.DEMO_MODE).toBe(false);
    expect(config.MIDNIGHT_MIN_DUST).toBe(60);
    expect(config.midnight.networkId).toBe("preview");
    expect(config.midnight.proofServer).toBe("http://127.0.0.1:6300");
    expect(config.console).toMatchObject({
      bankId: "bank-a",
      displayName: "Bank A (Colombo)",
      theme: "bank-a",
    });
    expect(config.sessionSecret).toHaveLength(32);
    expect(Object.isFrozen(config)).toBe(true);
    expect("SESSION_SECRET" in config).toBe(false);
  });

  it.each(REQUIRED)("refuses to start without %s, and names it", (name) => {
    const error = refusal(without(name));
    expect(error.missing).toEqual([name]);
    expect(error.invalid).toEqual([]);
    expect(error.message).toContain(`${name}: missing. Expected `);
    expect(error.message).toContain("The bank node did not start.");
    expect(error.message).toContain("See apps/bank-node/.env.example");
  });

  it("names every missing variable at once, and counts an empty value as missing", () => {
    expect(refusal({}).missing).toEqual([...REQUIRED].sort());
    const error = refusal({ ...ENV, DATABASE_URL: "", SESSION_SECRET: "" });
    expect(error.missing).toEqual(["DATABASE_URL", "SESSION_SECRET"]);
  });

  it("has a required list that is every variable without a default", () => {
    // If a variable is added to the schema without a default, it must be in REQUIRED above.
    const optional = CONFIG_VARIABLES.filter((name) => !REQUIRED.includes(name));
    expect(() => loadConfig(without(...optional))).not.toThrow();
  });

  it("takes the console API's own settings, and has none of them when they are left out", () => {
    const base = loadConfig(ENV);
    expect(base.PEER_SECRETS_FILE).toBeUndefined();
    expect(base.LOAN_SYSTEM_API_KEY_FILE).toBeUndefined();
    expect(base.WEB_ORIGIN).toBeUndefined();
    expect(base.CONSOLE_ORIGIN).toBeUndefined();
    const config = loadConfig({
      ...ENV,
      PEER_SECRETS_FILE: "/keys/bank-a/peer-secrets.json",
      LOAN_SYSTEM_API_KEY_FILE: "/keys/bank-a/loan-system-api-key",
      WEB_ORIGIN: "https://app.clearshade.test",
      CONSOLE_ORIGIN: "http://bank-a.localhost:4101",
    });
    expect(config.PEER_SECRETS_FILE).toBe("/keys/bank-a/peer-secrets.json");
    expect(config.LOAN_SYSTEM_API_KEY_FILE).toBe("/keys/bank-a/loan-system-api-key");
    expect(config.WEB_ORIGIN).toBe("https://app.clearshade.test");
    expect(config.CONSOLE_ORIGIN).toBe("http://bank-a.localhost:4101");
  });

  it.each([
    ["NODE_ENV", "staging"],
    ["LOG_LEVEL", "loud"],
    ["BANK_ID", "bank-d"],
    ["PORT", "70000"],
    ["PORT", "http"],
    ["DATABASE_URL", "mysql://bank_a@127.0.0.1/bank_a"],
    ["PLATFORM_API_URL", "ftp://platform.example"],
    ["KOIOS_URL", "https://api.koios.rest/api/v1"],
    ["KOIOS_URL", "http://preprod.koios.rest/api/v1"],
    ["KOIOS_URL", "https://user:pass@preprod.koios.rest/api/v1"],
    ["MIDNIGHT_NETWORK_ID", "mainnet"],
    ["MIDNIGHT_INDEXER_WS_URL", "https://indexer.example/ws"],
    ["MIDNIGHT_MIN_DUST", "-1"],
    ["CHECKER_PUBLIC_KEY", "d4".repeat(31)],
    ["CHECKER_PUBLIC_KEY", "D4".repeat(32)],
    ["SESSION_SECRET", Buffer.alloc(31, 7).toString("base64")],
    ["SESSION_SECRET", Buffer.alloc(31, 7).toString("base64url")],
    ["SESSION_SECRET", "not base64 at all !!"],
    ["DEMO_MODE", "yes"],
    ["ENFORCE_ROUNDING", "day"],
    ["ENFORCE_ROUNDING", "hour"],
    [
      "FEE_SPONSOR_ADDRESS",
      "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgse35a3x",
    ],
    ["FEE_SPONSOR_ADDRESS", "not-an-address"],
    ["BANK_ROLES", "owner"],
    ["BANK_THEME", "bank-z"],
    ["CARDANO_TX_URL_TEMPLATE", "https://explorer.example/tx/"],
    ["WEB_ORIGIN", "http://localhost:3000/"],
    ["CONSOLE_ORIGIN", "http://bank-a.localhost:4101/"],
    ["CONSOLE_ORIGIN", "http://bank-a.localhost:4101/inbox"],
    ["CONSOLE_ORIGIN", "bank-a.localhost:4101"],
    ["WEB_ORIGIN", "http://localhost:3000/faucet"],
    ["WEB_ORIGIN", "ftp://localhost:3000"],
    ["WEB_ORIGIN", "localhost:3000"],
  ])("refuses %s when it is not valid, and names it", (name, value) => {
    const error = refusal({ ...ENV, [name]: value });
    expect(error.invalid).toEqual([name]);
    expect(error.missing).toEqual([]);
    expect(error.message).toContain(`${name}: not valid. Expected `);
  });

  it("never repeats a value in the error, because a value may be a secret", () => {
    const secretLooking = "postgres-password-9f8e7d6c";
    const error = refusal({
      ...ENV,
      DATABASE_URL: `mysql://bank_a:${secretLooking}@127.0.0.1/bank_a`,
      SESSION_SECRET: "short-session-secret-value",
      PLATFORM_API_URL: `ftp://key:${secretLooking}@platform.example`,
      BANK_ROLES: `owner-${secretLooking}`,
    });
    expect(error.invalid).toEqual(["BANK_ROLES", "DATABASE_URL", "PLATFORM_API_URL", "SESSION_SECRET"]);
    expect(error.message).not.toContain(secretLooking);
    expect(error.message).not.toContain("short-session-secret-value");
    expect(JSON.stringify(error)).not.toContain(secretLooking);
  });

  it("reads Cardano through Koios, and has no Blockfrost variable", () => {
    expect(CONFIG_VARIABLES).toContain("KOIOS_URL");
    expect(CONFIG_VARIABLES.some((name) => name.includes("BLOCKFROST"))).toBe(false);
    expect(loadConfig({ ...ENV, KOIOS_URL: "https://preview.koios.rest/api/v1/" }).KOIOS_URL).toBe(
      "https://preview.koios.rest/api/v1",
    );
  });
});

describe("rounding the enforcement date", () => {
  it("is to the week unless said otherwise", () => {
    expect(loadConfig(ENV).ENFORCE_ROUNDING).toBe("week");
    expect(loadConfig({ ...ENV, ENFORCE_ROUNDING: "week", DEMO_MODE: "true" }).ENFORCE_ROUNDING).toBe("week");
  });

  it("is to the hour only in demo mode: the node refuses to start otherwise", () => {
    expect(loadConfig({ ...ENV, ENFORCE_ROUNDING: "hour", DEMO_MODE: "true" }).ENFORCE_ROUNDING).toBe("hour");
    for (const demo of [undefined, "false"])
      expect(refusal({ ...ENV, ENFORCE_ROUNDING: "hour", DEMO_MODE: demo }).invalid).toEqual([
        "ENFORCE_ROUNDING",
      ]);
  });
});

describe("the Cardano member key belongs to Bank C alone", () => {
  it("is required for Bank C", () => {
    const error = refusal({ ...ENV, BANK_ID: "bank-c", BANK_ROLES: "importer-bank" });
    expect(error.missing).toEqual(["CARDANO_MEMBER_KEY_FILE"]);
    expect(
      loadConfig({
        ...ENV,
        BANK_ID: "bank-c",
        BANK_ROLES: "importer-bank",
        CARDANO_MEMBER_KEY_FILE: files.cardanoKeyFile,
      }).CARDANO_MEMBER_KEY_FILE,
    ).toBe(files.cardanoKeyFile);
  });

  it.each(["bank-a", "bank-b"])("is refused for %s", (bank) => {
    const error = refusal({ ...ENV, BANK_ID: bank, CARDANO_MEMBER_KEY_FILE: files.cardanoKeyFile });
    expect(error.invalid).toEqual(["CARDANO_MEMBER_KEY_FILE"]);
  });
});

describe("the proof server's address", () => {
  it("is this machine by default, and may be set to this machine", () => {
    expect(loadConfig({ ...ENV, PROOF_SERVER_URL: "http://localhost:6301" }).midnight.proofServer).toBe(
      "http://localhost:6301",
    );
  });

  it.each([
    "http://proof-server:6300",
    "http://10.0.0.5:6300",
    "https://proofs.example.com",
    "http://8.8.8.8:6300",
  ])("refuses %s when no extra host is allowed", (url) => {
    expect(refusal({ ...ENV, PROOF_SERVER_URL: url }).invalid).toEqual(["PROOF_SERVER_URL"]);
  });

  it("takes a container host name only when it is listed", () => {
    const config = loadConfig({
      ...ENV,
      PROOF_SERVER_URL: "http://proof-server:6300",
      PROOF_SERVER_ALLOWED_HOSTS: "proof-server, 10.0.0.5",
    });
    expect(config.midnight.proofServer).toBe("http://proof-server:6300");
    expect(
      refusal({
        ...ENV,
        PROOF_SERVER_URL: "http://other-host:6300",
        PROOF_SERVER_ALLOWED_HOSTS: "proof-server",
      }).invalid,
    ).toEqual(["PROOF_SERVER_URL"]);
  });

  it.each(["proofs.example.com", "8.8.8.8", "proof-server,203.0.113.9"])(
    "refuses a public address in the list of allowed hosts (%s)",
    (hosts) => {
      const error = refusal({ ...ENV, PROOF_SERVER_ALLOWED_HOSTS: hosts });
      expect(error.invalid).toEqual(["PROOF_SERVER_ALLOWED_HOSTS"]);
      expect(error.message).not.toContain(hosts);
    },
  );
});

describe(".env.example", () => {
  const example = readFileSync(new URL("../.env.example", import.meta.url), "utf8");
  const listed = new Set(
    example
      .split("\n")
      .map((line) => /^#? ?([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
      .filter((name): name is string => name !== undefined),
  );

  it("lists every variable the node reads", () => {
    expect(CONFIG_VARIABLES.filter((name) => !listed.has(name))).toEqual([]);
  });

  it("lists no variable the node does not read", () => {
    expect([...listed].filter((name) => !CONFIG_VARIABLES.includes(name))).toEqual([]);
  });

  it("holds placeholders, never a value that could be a real secret", () => {
    expect(example).toContain("SESSION_SECRET=<random-32-bytes-base64>");
    expect(example).not.toContain(TEST_SESSION_SECRET);
    expect(example).not.toMatch(/cs_test_[A-Za-z0-9_-]{20,}/);
    expect(example).not.toMatch(/^[A-Z_]+=[0-9a-f]{64}$/m);
    // Its uncommented lines, with the placeholders filled in, are a configuration the node takes.
    const fromExample = Object.fromEntries(
      example
        .split("\n")
        .map((line) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => [match[1] ?? "", match[2] ?? ""]),
    );
    expect(() =>
      loadConfig({
        ...fromExample,
        DATABASE_URL: ENV.DATABASE_URL,
        SESSION_SECRET: TEST_SESSION_SECRET,
        CHECKER_PUBLIC_KEY: ENV.CHECKER_PUBLIC_KEY,
      }),
    ).not.toThrow();
  });
});
