import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashApiKey } from "../../src/auth/api-keys.js";
import { verifyPassword } from "../../src/auth/password.js";
import { ScriptConfigError } from "../../src/db/cli.js";
import { createDb, type Db } from "../../src/db/client.js";
import { runMigrations } from "../../src/db/migrate.js";
import {
  bankRegistryKeysFrom,
  registryKeyVariable,
  seed,
  SEED_API_KEYS,
  SEED_ORGANISATIONS,
  SEED_USERS,
  type SeedOptions,
} from "../../src/db/seed.js";
import {
  createTestDatabase,
  dumpEverything,
  findTestDatabase,
  fixedBytes,
  type TestDatabase,
} from "./harness.js";

const found = await findTestDatabase();

// Made up for these tests. Not a password of anything.
const FIRST_PASSWORD = "fake-demo-password-one";
const SECOND_PASSWORD = "fake-demo-password-two";

const KEY_IN_OUTPUT = /cs_test_[A-Za-z0-9_-]{43}/g;

describe.skipIf(!found.ok)("seed", () => {
  let database: TestDatabase;
  let db: Db;
  const random = fixedBytes();

  beforeAll(async () => {
    if (!found.ok) return;
    database = await createTestDatabase(found.url);
    await runMigrations(database.owner);
    // As the API's own role: the seed needs no more rights than the API has.
    db = createDb(database.app);
  });
  afterAll(async () => {
    await database?.drop();
  });

  async function run(options: Partial<SeedOptions> = {}) {
    const lines: string[] = [];
    const report = await seed(db, {
      demoPassword: FIRST_PASSWORD,
      random,
      print: (line) => lines.push(line),
      ...options,
    });
    const output = lines.join("\n");
    return { report, output, keys: output.match(KEY_IN_OUTPUT) ?? [] };
  }

  const counts = async () => {
    const result: Record<string, number> = {};
    for (const table of ["organisations", "users", "memberships", "api_keys", "sessions", "audit_log"]) {
      const { rows } = await database.admin.query<{ count: string }>(`select count(*) from ${table}`);
      result[table] = Number(rows[0]?.count);
    }
    return result;
  };
  const storedKeys = async () =>
    (
      await database.admin.query<{
        slug: string;
        name: string;
        prefix: string;
        key_hash: string;
        scopes: string[];
      }>(
        "select o.slug, k.name, k.prefix, k.key_hash, k.scopes from api_keys k join organisations o on o.id = k.organisation_id order by o.slug, k.name",
      )
    ).rows;
  const passwordHash = async (email: string) =>
    (
      await database.admin.query<{ password_hash: string }>(
        "select password_hash from users where email = $1",
        [email],
      )
    ).rows[0]?.password_hash ?? "";

  let firstKeys: string[] = [];

  it("seed_prints_api_keys_once", async () => {
    const first = await run();
    firstKeys = first.keys;
    expect(first.keys).toHaveLength(SEED_API_KEYS.length);
    expect(new Set(first.keys).size).toBe(SEED_API_KEYS.length);
    expect(first.report.apiKeys.map((key) => key.outcome)).toEqual([
      "created",
      "created",
      "created",
      "created",
    ]);
    for (const key of SEED_API_KEYS)
      expect(first.output).toContain(`API key ${key.organisation}/${key.name}: created`);

    const second = await run();
    expect(second.keys).toEqual([]);
    expect(second.output).not.toContain("cs_test_");
    expect(second.report.apiKeys.map((key) => key.outcome)).toEqual(["exists", "exists", "exists", "exists"]);
    for (const key of SEED_API_KEYS)
      expect(second.output).toContain(`API key ${key.organisation}/${key.name}: exists, not shown again.`);
  });

  it("seed_is_idempotent", async () => {
    const before = { counts: await counts(), keys: await storedKeys(), dump: await dumpStable() };
    expect(before.counts).toEqual({
      organisations: SEED_ORGANISATIONS.length,
      users: SEED_USERS.length,
      memberships: SEED_USERS.length,
      api_keys: SEED_API_KEYS.length,
      sessions: 0,
      audit_log: 0,
    });
    await run();
    await run();
    expect({ counts: await counts(), keys: await storedKeys(), dump: await dumpStable() }).toEqual(before);
  });

  /** Everything stored, without the columns that say when a row was last touched. */
  async function dumpStable(): Promise<string> {
    return (await dumpEverything(database.admin)).replace(/"updated_at":"[^"]+"/g, '"updated_at":"…"');
  }

  it("api_keys_store_only_hashes", async () => {
    const dump = await dumpEverything(database.admin);
    expect(firstKeys).toHaveLength(SEED_API_KEYS.length);
    for (const key of firstKeys) expect(dump).not.toContain(key);
    // The 12-character prefix (`cs_test_` and four more) is stored for display. Nothing longer is.
    expect(dump).not.toMatch(/cs_test_[A-Za-z0-9_-]{5,}/);
    expect(dump.match(/cs_test_[A-Za-z0-9_-]{4}"/g)).toHaveLength(SEED_API_KEYS.length);

    const stored = await storedKeys();
    expect(stored.map((row) => row.key_hash).sort()).toEqual(firstKeys.map((key) => hashApiKey(key)).sort());
    for (const row of stored) {
      expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
      const key = firstKeys.find((candidate) => hashApiKey(candidate) === row.key_hash);
      expect(row.prefix).toBe(key?.slice(0, 12));
      expect(row.scopes.length).toBeGreaterThan(0);
    }
  });

  it("passwords_are_argon2id", async () => {
    const { rows } = await database.admin.query<{ email: string; password_hash: string }>(
      "select email, password_hash from users order by email",
    );
    expect(rows.map((row) => row.email)).toEqual(SEED_USERS.map((user) => user.email).sort());
    for (const row of rows) {
      expect(row.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      expect(await verifyPassword(row.password_hash, FIRST_PASSWORD)).toBe(true);
      expect(await verifyPassword(row.password_hash, SECOND_PASSWORD)).toBe(false);
    }
    // Each user has their own salt, so the same password gives four different hashes.
    expect(new Set(rows.map((row) => row.password_hash)).size).toBe(rows.length);
    expect(await dumpEverything(database.admin)).not.toContain(FIRST_PASSWORD);
  });

  it("never prints the password it was given", async () => {
    const { output } = await run({ resetPasswords: true });
    expect(output).not.toContain(FIRST_PASSWORD);
    expect(output).toContain("the value of SEED_DEMO_PASSWORD");
  });

  it("keeps an existing user's password unless told to reset it", async () => {
    const email = SEED_USERS[0]!.email;
    const kept = await run({ demoPassword: SECOND_PASSWORD });
    expect(kept.report.passwordsSet).toEqual([]);
    expect(kept.output).toContain(`User ${email} (carrier, demo-ocean-line): exists, password kept.`);
    expect(await verifyPassword(await passwordHash(email), FIRST_PASSWORD)).toBe(true);
    expect(await verifyPassword(await passwordHash(email), SECOND_PASSWORD)).toBe(false);

    const reset = await run({ demoPassword: SECOND_PASSWORD, resetPasswords: true });
    expect(reset.report.passwordsSet).toEqual(SEED_USERS.map((user) => user.email));
    expect(reset.report.usersCreated).toEqual([]);
    expect(await verifyPassword(await passwordHash(email), SECOND_PASSWORD)).toBe(true);
    expect(await verifyPassword(await passwordHash(email), FIRST_PASSWORD)).toBe(false);
    expect(await counts()).toMatchObject({ users: SEED_USERS.length, memberships: SEED_USERS.length });
  });

  it("makes up a password when none is given, and prints it once", async () => {
    const generated = await run({ demoPassword: undefined, resetPasswords: true });
    expect(generated.report.passwordGenerated).toBe(true);
    const shown = /shown once: (\S+)$/m.exec(generated.output)?.[1] ?? "";
    expect(shown.length).toBeGreaterThanOrEqual(20);
    expect(await verifyPassword(await passwordHash(SEED_USERS[1]!.email), shown)).toBe(true);
    expect(await dumpEverything(database.admin)).not.toContain(shown);

    // Nobody needs a password on the next run, so none is made up or printed.
    const next = await run({ demoPassword: undefined });
    expect(next.report.passwordGenerated).toBe(false);
    expect(next.output).not.toMatch(/shown once/);
    expect(await verifyPassword(await passwordHash(SEED_USERS[1]!.email), shown)).toBe(true);
  });

  it("issues new keys only with rotateKeys, and the old ones stop existing", async () => {
    const before = await storedKeys();
    const rotated = await run({ rotateKeys: true });
    expect(rotated.keys).toHaveLength(SEED_API_KEYS.length);
    expect(rotated.report.apiKeys.map((key) => key.outcome)).toEqual([
      "rotated",
      "rotated",
      "rotated",
      "rotated",
    ]);

    const after = await storedKeys();
    expect(after).toHaveLength(before.length);
    const oldHashes = new Set(before.map((row) => row.key_hash));
    for (const row of after) expect(oldHashes.has(row.key_hash)).toBe(false);
    expect(after.map((row) => row.key_hash).sort()).toEqual(
      rotated.keys.map((key) => hashApiKey(key)).sort(),
    );
    for (const key of rotated.keys) expect(firstKeys).not.toContain(key);
  });

  it("refuses a password the API would refuse, and changes nothing", async () => {
    const before = await dumpEverything(database.admin);
    for (const demoPassword of ["short", "x".repeat(257)]) {
      const attempt = run({ demoPassword, resetPasswords: true, rotateKeys: true });
      await expect(attempt).rejects.toBeInstanceOf(ScriptConfigError);
      await expect(attempt).rejects.not.toThrow(demoPassword);
    }
    expect(await dumpEverything(database.admin)).toBe(before);
  });

  it("keeps nothing if the report cannot be printed", async () => {
    const before = await storedKeys();
    await expect(
      run({
        rotateKeys: true,
        print: () => {
          throw new Error("stdout is closed");
        },
      }),
    ).rejects.toThrow("stdout is closed");
    // The keys that could not be shown were not stored.
    expect(await storedKeys()).toEqual(before);
  });

  it("puts each user in their organisation with their role, and each key with its organisation", async () => {
    const { rows } = await database.admin.query<{ email: string; slug: string; role: string }>(
      "select u.email, o.slug, m.role from memberships m join users u on u.id = m.user_id join organisations o on o.id = m.organisation_id order by u.email",
    );
    expect(rows).toEqual(
      [...SEED_USERS]
        .sort((a, b) => a.email.localeCompare(b.email))
        .map((user) => ({ email: user.email, slug: user.organisation, role: user.role })),
    );
    const keys = await database.admin.query<{ slug: string; name: string; role: string; kind: string }>(
      "select o.slug, k.name, k.role, o.kind from api_keys k join organisations o on o.id = k.organisation_id order by o.slug",
    );
    expect(keys.rows).toEqual([
      { slug: "bank-a", name: "bank-node", role: "bank_node", kind: "bank" },
      { slug: "bank-b", name: "bank-node", role: "bank_node", kind: "bank" },
      { slug: "bank-c", name: "bank-node", role: "bank_node", kind: "bank" },
      { slug: "demo-ocean-line", name: "carrier-simulator", role: "carrier", kind: "carrier" },
    ]);
  });

  it("brings a changed row back to its seeded values", async () => {
    await database.admin.query("update organisations set name = 'Renamed by hand' where slug = 'bank-a'");
    await database.admin.query("update api_keys set scopes = '{}' where name = 'carrier-simulator'");
    await run();
    const { rows } = await database.admin.query<{ name: string }>(
      "select name from organisations where slug = 'bank-a'",
    );
    expect(rows[0]?.name).toBe("Bank A (Colombo)");
    expect((await storedKeys()).every((row) => row.scopes.length > 0)).toBe(true);
  });
});

describe.skipIf(!found.ok)("the seeded banks' registry keys", () => {
  /** Test values: key hashes of no key. */
  const KEY_C = "c7".repeat(28);
  const OTHER = "c8".repeat(28);
  let database: TestDatabase;
  const lines: string[] = [];
  const run = (bankRegistryKeys?: Record<string, string>) =>
    seed(createDb(database.app), {
      demoPassword: FIRST_PASSWORD,
      random: fixedBytes(),
      print: (line) => lines.push(line),
      ...(bankRegistryKeys === undefined ? {} : { bankRegistryKeys }),
    });
  const stored = async () =>
    Object.fromEntries(
      (
        await database.admin.query<{ slug: string; registry_key_hash: string | null }>(
          "select slug, registry_key_hash from organisations where kind = 'bank' order by slug",
        )
      ).rows.map((row) => [row.slug, row.registry_key_hash]),
    );

  beforeAll(async () => {
    if (!found.ok) return;
    database = await createTestDatabase(found.url);
    await runMigrations(database.owner);
  });
  afterAll(async () => {
    await database?.drop();
  });

  it("sets a bank's key from configuration only, and keeps it when configuration is silent", async () => {
    await run();
    expect(await stored()).toEqual({ "bank-a": null, "bank-b": null, "bank-c": null });
    expect(lines.join("\n")).toContain("Registry key of bank-c: not given (BANK_C_REGISTRY_KEY_HASH)");

    await run(bankRegistryKeysFrom({ BANK_C_REGISTRY_KEY_HASH: KEY_C, BANK_A_REGISTRY_KEY_HASH: "" }));
    expect(await stored()).toEqual({ "bank-a": null, "bank-b": null, "bank-c": KEY_C });
    // Run again without it: the key is kept, not cleared and not made up.
    await run();
    expect(await stored()).toEqual({ "bank-a": null, "bank-b": null, "bank-c": KEY_C });
    await run({ "bank-c": OTHER });
    expect((await stored())["bank-c"]).toBe(OTHER);
  });

  it("refuses a value that is not a key hash, a key for an organisation that is not a bank, and one key for two banks", async () => {
    const before = await stored();
    await expect(run({ "bank-a": "not-a-key-hash" })).rejects.toThrow(/BANK_A_REGISTRY_KEY_HASH/);
    await expect(run({ "bank-a": KEY_C.toUpperCase() })).rejects.toThrow(/56 lowercase/);
    await expect(run({ "demo-tea-exports": KEY_C })).rejects.toThrow(/not a seeded bank/);
    // One bank per key: the database refuses the second, and the whole seed with it.
    await expect(run({ "bank-b": OTHER })).rejects.toThrow();
    expect(await stored()).toEqual(before);
    expect(registryKeyVariable("bank-c")).toBe("BANK_C_REGISTRY_KEY_HASH");
  });
});

describe("the seed's data", () => {
  it("names only made-up organisations and people", () => {
    expect(SEED_ORGANISATIONS.map((organisation) => organisation.slug)).toEqual([
      "demo-ocean-line",
      "demo-tea-exports",
      "demo-imports-hamburg",
      "bank-a",
      "bank-b",
      "bank-c",
      "consortium",
    ]);
    for (const organisation of SEED_ORGANISATIONS)
      expect(organisation.name).toMatch(/Demo|Bank [ABC] \(|\(demo\)/);
    // The domain is reserved for testing and cannot receive mail.
    for (const user of SEED_USERS) expect(user.email).toMatch(/^[a-z]+@demo\.clearshade\.test$/);
    expect(SEED_USERS.map((user) => user.role).sort()).toEqual(["admin", "carrier", "exporter", "importer"]);
    expect(SEED_ORGANISATIONS.filter((organisation) => organisation.carrierCode !== undefined)).toEqual([
      { slug: "demo-ocean-line", name: "Demo Ocean Line", kind: "carrier", carrierCode: "DEMO" },
    ]);
  });

  it("seeds a key for each bank's node and one for the carrier simulator, each for an organisation it creates", () => {
    const slugs = new Set(SEED_ORGANISATIONS.map((organisation) => organisation.slug));
    for (const entry of [...SEED_API_KEYS, ...SEED_USERS]) expect(slugs.has(entry.organisation)).toBe(true);
    const banks = SEED_ORGANISATIONS.filter((organisation) => organisation.kind === "bank").map(
      (bank) => bank.slug,
    );
    expect(SEED_API_KEYS.filter((key) => key.role === "bank_node").map((key) => key.organisation)).toEqual(
      banks,
    );
    expect(SEED_API_KEYS.filter((key) => key.role === "carrier")).toHaveLength(1);
  });
});
