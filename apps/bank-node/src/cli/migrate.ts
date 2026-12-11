/*
 * Applies the bank database's migrations.
 *
 *   pnpm --filter @clearshade/bank-node db:migrate --bank a
 *
 * Run it as the role that owns the bank's database (bank_a, bank_b, bank_c). Safe to repeat:
 * migrations that have run are skipped.
 */
import { z } from "zod";

import { createPool, migrate } from "../db/client.js";
import { bankEnv, failureCode, run, UsageError } from "./env.js";

const DatabaseUrl = z.url({ protocol: /^postgres(?:ql)?$/ });

async function main(): Promise<void> {
  const url = DatabaseUrl.safeParse(bankEnv(process.argv.slice(2)).DATABASE_URL);
  if (!url.success) throw new UsageError("DATABASE_URL is missing or is not a postgres:// URL.");
  const pool = createPool({ connectionString: url.data, max: 1 });
  try {
    await migrate(pool);
    process.stdout.write("The bank database is up to date.\n");
  } finally {
    await pool.end();
  }
}

run(main, (error) =>
  error instanceof UsageError ? error.message : `The migrations did not run: ${failureCode(error)}`,
);
