/*
 * Prints the key hash of an organisation's custody key, and nothing else:
 *
 *   pnpm --filter @clearshade/api custody:key-hash -- --org demo-ocean-line
 *
 * The carrier's key hash goes into the registry datum (#10). A key hash is public: it is what the
 * chain knows the key by. This script cannot print a key: it reads the hash column only, and needs
 * no master key.
 */
import { parseArgs } from "node:util";

import { and, eq } from "drizzle-orm";

import { isMain, requireDatabaseUrl, ScriptConfigError } from "../db/cli.js";
import { createDb, type Db } from "../db/client.js";
import { createPool } from "../db/pool.js";
import { custodyKeys, organisations } from "../db/schema.js";
import type { KeyPurpose } from "./keystore.js";

const PURPOSES: readonly KeyPurpose[] = ["carrier_member", "holder"];

/** The key hash of an organisation's key, by the organisation's slug. Throws if there is none. */
export async function custodyKeyHash(db: Db, organisation: string, purpose: KeyPurpose): Promise<string> {
  const [row] = await db
    .select({ keyHash: custodyKeys.keyHash })
    .from(custodyKeys)
    .innerJoin(organisations, eq(organisations.id, custodyKeys.organisationId))
    .where(and(eq(organisations.slug, organisation), eq(custodyKeys.purpose, purpose)));
  if (row === undefined)
    throw new ScriptConfigError(
      `No ${purpose} custody key for "${organisation}". Run db:seed with CUSTODY_MASTER_KEY set.`,
    );
  return row.keyHash;
}

export function parseKeyHashArgs(args: string[]): { organisation: string; purpose: KeyPurpose } {
  const { values } = parseArgs({
    args: args.filter((argument) => argument !== "--"),
    options: { org: { type: "string" }, purpose: { type: "string", default: "carrier_member" } },
    strict: true,
    allowPositionals: false,
  });
  if (values.org === undefined || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(values.org))
    throw new ScriptConfigError("Give the organisation: --org demo-ocean-line");
  const purpose = PURPOSES.find((candidate) => candidate === values.purpose);
  if (purpose === undefined) throw new ScriptConfigError(`--purpose is one of: ${PURPOSES.join(", ")}`);
  return { organisation: values.org, purpose };
}

async function main(): Promise<void> {
  const { organisation, purpose } = parseKeyHashArgs(process.argv.slice(2));
  const pool = createPool({ connectionString: requireDatabaseUrl("DATABASE_URL") });
  try {
    process.stdout.write(`${await custodyKeyHash(createDb(pool), organisation, purpose)}\n`);
  } finally {
    await pool.end();
  }
}

if (isMain(import.meta.url)) {
  main().catch((error: unknown) => {
    const message =
      error instanceof ScriptConfigError || (error instanceof TypeError && "code" in error)
        ? error.message
        : "The key hash could not be read.";
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
