/*
 * The seed: the fictional organisations of the demo, one person per role, and an API key for each
 * bank node and for the carrier simulator.
 *
 *   pnpm --filter @clearshade/api db:seed [-- --reset-passwords] [-- --rotate-keys]
 *
 * It can be run any number of times. Rows are found by their natural keys (an organisation's slug,
 * a user's email, an API key's organisation and name) and brought to the values below; nothing is
 * duplicated.
 *
 * Secrets are never in this file and never written to a file by it:
 *   - passwords come from SEED_DEMO_PASSWORD. If it is not set, one password is made up and printed
 *     once. A user who already exists keeps their password, unless --reset-passwords is given;
 *   - a new API key is printed once, when it is made. A key that already exists is reported as
 *     "exists, not shown again"; --rotate-keys replaces every key with a new one.
 * Put what is printed into your own .env or the bank nodes' env files, which git ignores.
 *
 * Bank officers are not seeded: they sign in to their own bank's node. Custody keys are added by
 * the custody seed (#16).
 *
 * Every name here is made up. The `.test` domain cannot receive mail.
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

import { eq, inArray, sql } from "drizzle-orm";

import { hashPassword } from "../auth/password.js";
import { newApiKey, type RandomBytes } from "../auth/api-keys.js";
import { KEY_SCOPES } from "../auth/rbac.js";
import { ConfigError, readCustodyMasterKey } from "../config.js";
import { seedCustodyKeys } from "../custody/index.js";
import { databaseErrorCode, isMain, requireDatabaseUrl, ScriptConfigError } from "./cli.js";
import { createDb, type Db } from "./client.js";
import { createPool } from "./pool.js";
import { apiKeys, memberships, organisations, users } from "./schema.js";

type OrganisationSeed = {
  slug: string;
  name: string;
  kind: (typeof organisations.$inferInsert)["kind"];
  carrierCode?: string;
  country?: string;
};

/** The carrier code must equal the one the Cardano registry datum holds for this carrier (#10). */
export const DEMO_CARRIER_CODE = "DEMO";

export const SEED_ORGANISATIONS: readonly OrganisationSeed[] = [
  { slug: "demo-ocean-line", name: "Demo Ocean Line", kind: "carrier", carrierCode: DEMO_CARRIER_CODE },
  { slug: "demo-tea-exports", name: "Demo Tea Exports (Colombo)", kind: "exporter", country: "LK" },
  { slug: "demo-imports-hamburg", name: "Demo Imports (Hamburg)", kind: "importer", country: "DE" },
  { slug: "bank-a", name: "Bank A (Colombo)", kind: "bank", country: "LK" },
  { slug: "bank-b", name: "Bank B (Colombo)", kind: "bank", country: "LK" },
  { slug: "bank-c", name: "Bank C (Hamburg)", kind: "bank", country: "DE" },
  { slug: "consortium", name: "ClearShade Consortium (demo)", kind: "consortium" },
];

type UserSeed = {
  email: string;
  displayName: string;
  organisation: string;
  role: (typeof memberships.$inferInsert)["role"];
};

export const SEED_USERS: readonly UserSeed[] = [
  {
    email: "carrier@demo.clearshade.test",
    displayName: "Demo carrier clerk",
    organisation: "demo-ocean-line",
    role: "carrier",
  },
  {
    email: "exporter@demo.clearshade.test",
    displayName: "Demo exporter clerk",
    organisation: "demo-tea-exports",
    role: "exporter",
  },
  {
    email: "importer@demo.clearshade.test",
    displayName: "Demo importer clerk",
    organisation: "demo-imports-hamburg",
    role: "importer",
  },
  {
    email: "admin@demo.clearshade.test",
    displayName: "Demo consortium admin",
    organisation: "consortium",
    role: "admin",
  },
];

type ApiKeySeed = {
  organisation: string;
  name: string;
  role: (typeof apiKeys.$inferInsert)["role"];
  scopes: string[];
};

/** What a bank node may ask the platform for: the event feed, the B/L lookup, and transactions to check and sign. */
export const BANK_NODE_SCOPES: string[] = [...KEY_SCOPES.bank_node];
export const CARRIER_SIMULATOR_SCOPES: string[] = [...KEY_SCOPES.carrier];

export const SEED_API_KEYS: readonly ApiKeySeed[] = [
  { organisation: "bank-a", name: "bank-node", role: "bank_node", scopes: BANK_NODE_SCOPES },
  { organisation: "bank-b", name: "bank-node", role: "bank_node", scopes: BANK_NODE_SCOPES },
  { organisation: "bank-c", name: "bank-node", role: "bank_node", scopes: BANK_NODE_SCOPES },
  {
    organisation: "demo-ocean-line",
    name: "carrier-simulator",
    role: "carrier",
    scopes: CARRIER_SIMULATOR_SCOPES,
  },
];

/** The API's rule for a password (#15). */
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 256;

export type SeedOptions = {
  /** The demo users' password (SEED_DEMO_PASSWORD). Left out, one is made up and printed once. */
  demoPassword?: string;
  /** Give existing users the password again. Without it they keep the one they have. */
  resetPasswords?: boolean;
  /** Replace every seeded API key with a new one. */
  rotateKeys?: boolean;
  /** Receives each line of the report. This is the only place a new key or password appears. */
  print: (line: string) => void;
  /** Where random bytes come from. Tests pass a fixed source. */
  random?: RandomBytes;
  /**
   * Each seeded bank's key hash in the Cardano registry, by the bank's slug (#43). From
   * configuration, never made here. A bank left out keeps what it has.
   */
  bankRegistryKeys?: Readonly<Record<string, string>>;
};

/** The variable that names a seeded bank's key hash in the Cardano registry: BANK_A_REGISTRY_KEY_HASH for bank-a. */
export const registryKeyVariable = (slug: string): string =>
  `${slug.toUpperCase().replaceAll("-", "_")}_REGISTRY_KEY_HASH`;

/** The seeded banks' registry key hashes, read from the environment. An empty value is no value. */
export function bankRegistryKeysFrom(env: Record<string, string | undefined>): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const organisation of SEED_ORGANISATIONS) {
    if (organisation.kind !== "bank") continue;
    const value = env[registryKeyVariable(organisation.slug)];
    if (value !== undefined && value !== "") keys[organisation.slug] = value;
  }
  return keys;
}

export type SeedReport = {
  organisations: number;
  usersCreated: string[];
  passwordsSet: string[];
  passwordGenerated: boolean;
  apiKeys: { organisation: string; name: string; outcome: "created" | "rotated" | "exists" }[];
};

/** Brings the seeded rows to their expected values, in one transaction. */
export async function seed(db: Db, options: SeedOptions): Promise<SeedReport> {
  const { print } = options;
  const random = options.random ?? randomBytes;
  if (
    options.demoPassword !== undefined &&
    (options.demoPassword.length < PASSWORD_MIN || options.demoPassword.length > PASSWORD_MAX)
  )
    throw new ScriptConfigError(
      `SEED_DEMO_PASSWORD must be ${PASSWORD_MIN} to ${PASSWORD_MAX} characters long.`,
    );

  const bankKeys = options.bankRegistryKeys ?? {};
  for (const [slug, keyHash] of Object.entries(bankKeys)) {
    const bank = SEED_ORGANISATIONS.find((organisation) => organisation.slug === slug);
    if (bank?.kind !== "bank")
      throw new ScriptConfigError(`A registry key is given for ${slug}, which is not a seeded bank.`);
    // A key hash is 28 bytes. The value is public on Cardano, so it may be named in the message.
    if (!/^[0-9a-f]{56}$/.test(keyHash))
      throw new ScriptConfigError(
        `${registryKeyVariable(slug)} must be a key hash: 56 lowercase hexadecimal characters.`,
      );
  }

  return db.transaction(async (tx) => {
    // Organisations, by slug.
    const organisationIds = new Map<string, string>();
    for (const organisation of SEED_ORGANISATIONS) {
      const registryKeyHash = bankKeys[organisation.slug];
      const values = {
        slug: organisation.slug,
        name: organisation.name,
        kind: organisation.kind,
        carrierCode: organisation.carrierCode ?? null,
        country: organisation.country ?? null,
        // Only where configuration names one: a bank that is left out keeps the key it has.
        ...(registryKeyHash === undefined ? {} : { registryKeyHash }),
      };
      const [row] = await tx
        .insert(organisations)
        .values(values)
        .onConflictDoUpdate({
          target: organisations.slug,
          set: { ...values, updatedAt: sql`now()` },
        })
        .returning({ id: organisations.id });
      if (row === undefined) throw new Error(`organisation ${organisation.slug} was not written`);
      organisationIds.set(organisation.slug, row.id);
    }
    const organisationId = (slug: string): string => {
      const id = organisationIds.get(slug);
      if (id === undefined) throw new Error(`the seed names an organisation it does not create: ${slug}`);
      return id;
    };

    // Users, by email. A password is hashed only for a user who needs one.
    const existing = await tx
      .select({ email: users.email })
      .from(users)
      .where(
        inArray(
          users.email,
          SEED_USERS.map((user) => user.email),
        ),
      );
    const existingEmails = new Set(existing.map((row) => row.email));
    const needPassword = SEED_USERS.filter(
      (user) => options.resetPasswords === true || !existingEmails.has(user.email),
    );
    let password = options.demoPassword;
    const passwordGenerated = password === undefined && needPassword.length > 0;
    if (passwordGenerated) password = Buffer.from(random(18)).toString("base64url");

    const usersCreated: string[] = [];
    const passwordsSet: string[] = [];
    for (const user of SEED_USERS) {
      let userId: string;
      if (needPassword.includes(user) && password !== undefined) {
        const passwordHash = await hashPassword(password);
        const [row] = await tx
          .insert(users)
          .values({ email: user.email, displayName: user.displayName, passwordHash })
          .onConflictDoUpdate({
            target: users.email,
            set: { displayName: user.displayName, passwordHash, updatedAt: sql`now()` },
          })
          .returning({ id: users.id });
        if (row === undefined) throw new Error(`user ${user.email} was not written`);
        userId = row.id;
        passwordsSet.push(user.email);
        if (!existingEmails.has(user.email)) usersCreated.push(user.email);
      } else {
        const [row] = await tx
          .update(users)
          .set({ displayName: user.displayName, updatedAt: sql`now()` })
          .where(eq(users.email, user.email))
          .returning({ id: users.id });
        if (row === undefined) throw new Error(`user ${user.email} was not found`);
        userId = row.id;
      }
      await tx
        .insert(memberships)
        // Each demo organisation has one person, who therefore administers it.
        .values({
          userId,
          organisationId: organisationId(user.organisation),
          role: user.role,
          isOrgAdmin: true,
        })
        .onConflictDoUpdate({
          target: [memberships.userId, memberships.organisationId],
          set: { role: user.role, isOrgAdmin: true },
        });
    }

    // API keys, by organisation and name. Only the hash and the first 12 characters are stored.
    const keyReport: SeedReport["apiKeys"] = [];
    const newKeys: { organisation: string; name: string; key: string }[] = [];
    for (const apiKey of SEED_API_KEYS) {
      const orgId = organisationId(apiKey.organisation);
      const [found] = await tx
        .select({ id: apiKeys.id })
        .from(apiKeys)
        .where(sql`${apiKeys.organisationId} = ${orgId} AND ${apiKeys.name} = ${apiKey.name}`);
      if (found !== undefined && options.rotateKeys !== true) {
        await tx
          .update(apiKeys)
          .set({ role: apiKey.role, scopes: apiKey.scopes })
          .where(eq(apiKeys.id, found.id));
        keyReport.push({ organisation: apiKey.organisation, name: apiKey.name, outcome: "exists" });
        continue;
      }
      const made = newApiKey(random);
      const values = {
        organisationId: orgId,
        name: apiKey.name,
        prefix: made.prefix,
        keyHash: made.hash,
        role: apiKey.role,
        scopes: apiKey.scopes,
      };
      await tx
        .insert(apiKeys)
        .values(values)
        .onConflictDoUpdate({
          target: [apiKeys.organisationId, apiKeys.name],
          set: { ...values, lastUsedAt: null, expiresAt: null, revokedAt: null, createdAt: sql`now()` },
        });
      newKeys.push({ organisation: apiKey.organisation, name: apiKey.name, key: made.key });
      keyReport.push({
        organisation: apiKey.organisation,
        name: apiKey.name,
        outcome: found === undefined ? "created" : "rotated",
      });
    }

    // The report. Printed after everything is written, inside the transaction: if a line cannot be
    // printed, nothing is kept, so a key is never stored without having been shown.
    print(`Organisations: ${SEED_ORGANISATIONS.length} in place.`);
    for (const user of SEED_USERS) {
      const state = usersCreated.includes(user.email)
        ? "created"
        : passwordsSet.includes(user.email)
          ? "exists, password reset"
          : "exists, password kept";
      print(`User ${user.email} (${user.role}, ${user.organisation}): ${state}.`);
    }
    if (passwordsSet.length > 0)
      print(
        passwordGenerated
          ? `Password for the users created or reset above, shown once: ${password}`
          : "Password for the users created or reset above: the value of SEED_DEMO_PASSWORD.",
      );
    for (const entry of keyReport) {
      const made = newKeys.find((key) => key.organisation === entry.organisation && key.name === entry.name);
      print(
        made === undefined
          ? `API key ${entry.organisation}/${entry.name}: exists, not shown again.`
          : `API key ${entry.organisation}/${entry.name}: ${entry.outcome}, shown once: ${made.key}`,
      );
    }
    if (newKeys.length > 0 || passwordGenerated)
      print("Keep what is shown above in your own .env or the bank nodes' env files. Never commit it.");
    // A bank's key in the Cardano registry: public, and needed for it to be a buyer's bank (#43).
    for (const organisation of SEED_ORGANISATIONS) {
      if (organisation.kind !== "bank") continue;
      const keyHash = bankKeys[organisation.slug];
      print(
        keyHash === undefined
          ? `Registry key of ${organisation.slug}: not given (${registryKeyVariable(organisation.slug)}); what it has is kept.`
          : `Registry key of ${organisation.slug}: ${keyHash}`,
      );
    }

    return {
      organisations: SEED_ORGANISATIONS.length,
      usersCreated,
      passwordsSet,
      passwordGenerated,
      apiKeys: keyReport,
    };
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((argument) => argument !== "--"),
    options: { "reset-passwords": { type: "boolean" }, "rotate-keys": { type: "boolean" } },
    strict: true,
    allowPositionals: false,
  });
  const demoPassword = process.env.SEED_DEMO_PASSWORD;
  const print = (line: string) => process.stdout.write(`${line}\n`);
  const masterKey = readCustodyMasterKey();
  const pool = createPool({ connectionString: requireDatabaseUrl("DATABASE_URL") });
  try {
    const db = createDb(pool);
    const bankRegistryKeys = bankRegistryKeysFrom(process.env);
    await seed(db, {
      bankRegistryKeys,
      ...(demoPassword === undefined || demoPassword === "" ? {} : { demoPassword }),
      resetPasswords: values["reset-passwords"] === true,
      rotateKeys: values["rotate-keys"] === true,
      print,
    });
    // The custody keys (#16): made inside the custody module, which reports their key hashes only.
    if (masterKey === undefined)
      print("Custody keys: not made. Set CUSTODY_MASTER_KEY and run the seed again.");
    else
      await seedCustodyKeys(db, {
        masterKey: masterKey.key,
        version: masterKey.version,
        random: randomBytes,
        now: new Date(),
        print,
      });
  } finally {
    await pool.end();
  }
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    // A database error can quote a row. Only our own messages are printed in full; for anything
    // else, the error's code.
    const message =
      error instanceof ScriptConfigError ||
      error instanceof ConfigError ||
      (error instanceof TypeError && "code" in error)
        ? error.message
        : `The seed failed (${databaseErrorCode(error) ?? (error instanceof Error ? error.name : "unknown error")}). Nothing was changed.`;
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
