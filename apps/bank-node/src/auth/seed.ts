/*
 * Creates a bank's first officer (#30): `pnpm --filter @clearshade/bank-node seed --bank a`.
 *
 * The password is made here, shown once by the command, and stored only as an argon2id hash.
 * Running it again changes nothing: an officer who exists keeps their password, and the command
 * says so. There is no way to read a password back.
 */
import { randomBytes } from "node:crypto";

import { sql } from "drizzle-orm";

import type { Audit } from "../audit.js";
import type { BankId } from "../config.js";
import type { Db } from "../db/client.js";
import { officers } from "../db/schema.js";
import { hashPassword } from "./passwords.js";

export type SeedOfficer = { email: string; name: string; role: "officer" | "approver" };

/** The demo officer of each bank. `.test` is a reserved name: these addresses receive no mail. */
export const DEFAULT_OFFICERS: Record<BankId, SeedOfficer> = {
  "bank-a": { email: "officer@bank-a.clearshade.test", name: "Bank A officer", role: "approver" },
  "bank-b": { email: "officer@bank-b.clearshade.test", name: "Bank B officer", role: "approver" },
  "bank-c": { email: "officer@bank-c.clearshade.test", name: "Bank C officer", role: "approver" },
};

export type SeedResult =
  { created: true; email: string; password: string } | { created: false; email: string };

/** 18 random bytes as 24 URL-safe characters. */
const randomPassword = () => randomBytes(18).toString("base64url");

export async function seedOfficer(
  deps: { db: Db; audit: Audit },
  officer: SeedOfficer,
  generatePassword: () => string = randomPassword,
): Promise<SeedResult> {
  const email = officer.email.trim().toLowerCase();
  const existing = await deps.db
    .select({ id: officers.id })
    .from(officers)
    .where(sql`lower(${officers.email}) = ${email}`);
  if (existing.length > 0) return { created: false, email };

  const password = generatePassword();
  if (password.length < 16) throw new Error("a seeded password must be at least 16 characters");
  const passwordHash = await hashPassword(password);
  await deps.db.transaction(async (tx) => {
    const rows = await tx
      .insert(officers)
      .values({ email, name: officer.name, role: officer.role, passwordHash })
      .returning({ id: officers.id });
    const created = rows[0];
    if (created === undefined) throw new Error("the officer was not created");
    await deps.audit(
      { actor: "system", action: "officer.create", subject: created.id, detail: { role: officer.role } },
      tx,
    );
  });
  return { created: true, email, password };
}
