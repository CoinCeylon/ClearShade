import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readCustodyMasterKey, ConfigError } from "../../src/config.js";
import { SEED_CUSTODY_KEYS, seedCustodyKeys } from "../../src/custody/index.js";
import { custodyKeyHash, parseKeyHashArgs } from "../../src/custody/key-hash-cli.js";
import { ScriptConfigError } from "../../src/db/cli.js";
import { seededDatabase, type Seeded } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";

const found = await findTestDatabase();
const API_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** A test value: 32 bytes of 0x4d. The master key of nothing. */
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);
const NOW = new Date("2026-12-10T08:00:00.000Z");

/** Fixed bytes, different from call to call: no real key is made. */
function fixedSource(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from({ length: size }, (_unused, index) => (call * 43 + index * 17 + 9) % 256);
  };
}

describe.skipIf(!found.ok)("the custody seed and the key-hash command", () => {
  let seeded: Seeded;
  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });

  const run = async () => {
    const lines: string[] = [];
    const report = await seedCustodyKeys(seeded.db, {
      masterKey: TEST_MASTER_KEY,
      version: 1,
      random: fixedSource(),
      now: NOW,
      print: (line) => lines.push(line),
    });
    return { report, lines };
  };
  const count = async () =>
    Number(
      (await seeded.database.admin.query<{ count: string }>("select count(*) from custody_keys")).rows[0]
        ?.count,
    );

  it("makes the carrier's member key and the exporter's holder key once, and reports key hashes only", async () => {
    expect(SEED_CUSTODY_KEYS).toEqual([
      { organisation: "demo-ocean-line", purpose: "carrier_member" },
      { organisation: "demo-tea-exports", purpose: "holder" },
    ]);
    const first = await run();
    expect(first.report.map((entry) => [entry.organisation, entry.purpose, entry.outcome])).toEqual([
      ["demo-ocean-line", "carrier_member", "created"],
      ["demo-tea-exports", "holder", "created"],
    ]);
    expect(await count()).toBe(2);
    for (const line of first.lines)
      expect(line).toMatch(/^Custody key [a-z-]+\/[a-z_]+: created, key hash [0-9a-f]{56}\.$/);
    // Nothing printed is as long as a key, and the master key is not there in any spelling.
    const printed = first.lines.join("\n");
    expect(printed).not.toMatch(/[0-9a-f]{64}/);
    for (const spelling of ["hex", "base64", "base64url"] as const)
      expect(printed).not.toContain(TEST_MASTER_KEY.toString(spelling));

    // Again: the same keys, never replaced. The carrier's hash is in the on-chain registry.
    const second = await run();
    expect(second.report.map((entry) => entry.outcome)).toEqual(["exists", "exists"]);
    expect(second.report.map((entry) => entry.keyHash)).toEqual(first.report.map((entry) => entry.keyHash));
    expect(await count()).toBe(2);

    const audit = await seeded.database.admin.query<{
      action: string;
      actor_type: string;
      details: Record<string, unknown>;
    }>("select action, actor_type, details from audit_log where action = 'custody.key_created' order by id");
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0]).toMatchObject({
      actor_type: "custody",
      details: { keyHash: first.report[0]?.keyHash, purpose: "carrier_member" },
    });
    expect(await dumpEverything(seeded.database.admin)).not.toContain(TEST_MASTER_KEY.toString("base64"));
  });

  it("custody:key-hash gives the carrier's key hash, the one the registry datum needs", async () => {
    const { report } = await run();
    expect(await custodyKeyHash(seeded.db, "demo-ocean-line", "carrier_member")).toBe(report[0]?.keyHash);
    expect(await custodyKeyHash(seeded.db, "demo-tea-exports", "holder")).toBe(report[1]?.keyHash);
    // No such key: an error that says what to do, not an empty line.
    await expect(custodyKeyHash(seeded.db, "demo-ocean-line", "holder")).rejects.toThrow(ScriptConfigError);
    await expect(custodyKeyHash(seeded.db, "bank-a", "carrier_member")).rejects.toThrow(
      /No carrier_member custody key for "bank-a"/,
    );
  });

  /** The command itself, run as a process against this file's database. */
  const command = (args: string[]) => {
    const url = new URL(found.ok ? found.url : "postgres://none");
    url.pathname = `/${seeded.database.name}`;
    return spawnSync(process.execPath, ["--import", "tsx", "src/custody/key-hash-cli.ts", ...args], {
      cwd: API_ROOT,
      env: { PATH: process.env.PATH, DATABASE_URL: url.href },
      encoding: "utf8",
      timeout: 30_000,
    });
  };

  it("the command prints one line, the key hash, and nothing else", async () => {
    const { report } = await run();
    const printed = command(["--org", "demo-ocean-line"]);
    expect(printed.status).toBe(0);
    expect(printed.stdout).toBe(`${report[0]?.keyHash}\n`);
    expect(printed.stderr).toBe("");
    // The command is a new Node process that compiles the API's TypeScript before it runs: under a
    // second on a laptop and 10 to 12 seconds on the CI runner. The limit is for that start-up only.
  }, 60_000);

  it("the command exits 1 and prints nothing to stdout when there is no such key", () => {
    const none = command(["--org", "bank-a"]);
    expect(none.status).toBe(1);
    expect(none.stdout).toBe("");
    expect(none.stderr).toBe(
      'No carrier_member custody key for "bank-a". Run db:seed with CUSTODY_MASTER_KEY set.\n',
    );
    // The same start-up cost as the test above.
  }, 60_000);
});

describe("the key-hash command's arguments", () => {
  it("takes an organisation and, if given, which key", () => {
    expect(parseKeyHashArgs(["--org", "demo-ocean-line"])).toEqual({
      organisation: "demo-ocean-line",
      purpose: "carrier_member",
    });
    expect(parseKeyHashArgs(["--", "--org", "demo-tea-exports", "--purpose", "holder"])).toEqual({
      organisation: "demo-tea-exports",
      purpose: "holder",
    });
    expect(() => parseKeyHashArgs([])).toThrow(ScriptConfigError);
    expect(() => parseKeyHashArgs(["--org", "Not A Slug"])).toThrow(ScriptConfigError);
    expect(() => parseKeyHashArgs(["--org", "demo-ocean-line", "--purpose", "private"])).toThrow(
      /--purpose is one of/,
    );
    expect(() => parseKeyHashArgs(["--org", "demo-ocean-line", "--export"])).toThrow();
  });
});

describe("the custody master key in the configuration", () => {
  const key = TEST_MASTER_KEY.toString("base64");

  it("is read as exactly 32 bytes with its version, and is absent when not set", () => {
    expect(readCustodyMasterKey({})).toBeUndefined();
    expect(readCustodyMasterKey({ CUSTODY_MASTER_KEY: "" })).toBeUndefined();
    const read = readCustodyMasterKey({ CUSTODY_MASTER_KEY: key });
    expect(read?.key.equals(TEST_MASTER_KEY)).toBe(true);
    expect(read?.version).toBe(1);
    expect(readCustodyMasterKey({ CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: "7" })?.version).toBe(
      7,
    );
  });

  it("is refused, by name and without its value, when it is not 32 bytes or its version is not a whole number", () => {
    for (const [env, name] of [
      [{ CUSTODY_MASTER_KEY: "<random-32-bytes-base64>" }, "CUSTODY_MASTER_KEY"],
      [{ CUSTODY_MASTER_KEY: Buffer.alloc(31, 1).toString("base64") }, "CUSTODY_MASTER_KEY"],
      [{ CUSTODY_MASTER_KEY: Buffer.alloc(33, 1).toString("base64") }, "CUSTODY_MASTER_KEY"],
      [{ CUSTODY_MASTER_KEY: Buffer.alloc(64, 1).toString("base64") }, "CUSTODY_MASTER_KEY"],
      [{ CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: "0" }, "CUSTODY_MASTER_KEY_VERSION"],
      [{ CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: "one" }, "CUSTODY_MASTER_KEY_VERSION"],
      [{ CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: "1.5" }, "CUSTODY_MASTER_KEY_VERSION"],
    ] as const) {
      let error: unknown;
      try {
        readCustodyMasterKey(env);
      } catch (caught) {
        error = caught;
      }
      expect(error, JSON.stringify(Object.keys(env))).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).invalid).toEqual([name]);
      for (const value of Object.values(env))
        if (value.length > 3) expect((error as Error).message).not.toContain(value);
    }
  });
});
