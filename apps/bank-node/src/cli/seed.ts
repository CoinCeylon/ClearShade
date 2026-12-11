/*
 * pnpm --filter @clearshade/bank-node seed --bank a
 *
 * Creates the bank's first officer and prints the password once. See auth/seed.ts.
 * Optional: --email, --name, --role officer|approver.
 */
import { z } from "zod";

import { createAudit } from "../audit.js";
import { DEFAULT_OFFICERS, seedOfficer } from "../auth/seed.js";
import { BANK_IDS } from "../config.js";
import { createDb, createPool } from "../db/client.js";
import { createScrubber } from "../scrubber.js";
import { bankEnv, failureCode, option, run, UsageError } from "./env.js";

const Settings = z.object({
  BANK_ID: z.enum(BANK_IDS),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
});
const Officer = z.strictObject({
  email: z.email().max(254),
  name: z.string().trim().min(1).max(120),
  role: z.enum(["officer", "approver"]),
});

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const settings = Settings.safeParse(bankEnv(argv));
  if (!settings.success) throw new UsageError("BANK_ID and DATABASE_URL must be set. Pass --bank a, b or c.");
  const preset = DEFAULT_OFFICERS[settings.data.BANK_ID];
  const officer = Officer.safeParse({
    email: option(argv, "email") ?? preset.email,
    name: option(argv, "name") ?? preset.name,
    role: option(argv, "role") ?? preset.role,
  });
  if (!officer.success)
    throw new UsageError("--email must be an email address and --role officer or approver.");

  const pool = createPool({ connectionString: settings.data.DATABASE_URL, max: 1 });
  try {
    const db = createDb(pool);
    const result = await seedOfficer({ db, audit: createAudit(db, createScrubber()) }, officer.data);
    process.stdout.write(
      result.created
        ? `Created ${result.email}.\nPassword (shown once, stored only as a hash): ${result.password}\n`
        : `${result.email} already exists. Nothing was changed, and a password cannot be read back.\n`,
    );
  } finally {
    await pool.end();
  }
}

run(main, (error) =>
  error instanceof UsageError ? error.message : `The officer was not created: ${failureCode(error)}`,
);
