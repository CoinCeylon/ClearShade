/*
 * The custody part of the seed: the carrier member key of Demo Ocean Line and the holder key of
 * Demo Tea Exports, made if they are missing. A key is never replaced: the carrier's key hash is
 * in the on-chain registry, and the exporter's key holds its titles.
 *
 * Only key hashes are reported. The keys are made inside custody and stay there.
 */
import { and, eq } from "drizzle-orm";

import type { RandomBytes } from "../auth/api-keys.js";
import type { Db } from "../db/client.js";
import { custodyKeys, organisations } from "../db/schema.js";
import { writeCustodyAudit } from "./audit.js";
import { envKeyWrapper, generateKey, type KeyPurpose } from "./keystore.js";

export const SEED_CUSTODY_KEYS: readonly { organisation: string; purpose: KeyPurpose }[] = [
  { organisation: "demo-ocean-line", purpose: "carrier_member" },
  { organisation: "demo-tea-exports", purpose: "holder" },
];

export type CustodySeedReport = {
  organisation: string;
  purpose: KeyPurpose;
  keyHash: string;
  outcome: "created" | "exists";
}[];

export async function seedCustodyKeys(
  db: Db,
  options: {
    masterKey: Uint8Array;
    version: number;
    random: RandomBytes;
    now: Date;
    print: (line: string) => void;
  },
): Promise<CustodySeedReport> {
  const wrapper = envKeyWrapper(options.masterKey, options.version, options.random);
  const report: CustodySeedReport = [];
  for (const { organisation, purpose } of SEED_CUSTODY_KEYS) {
    const [owner] = await db
      .select({ id: organisations.id })
      .from(organisations)
      .where(eq(organisations.slug, organisation));
    if (owner === undefined)
      throw new Error(`the custody seed names an organisation that does not exist: ${organisation}`);
    const [existing] = await db
      .select({ keyHash: custodyKeys.keyHash })
      .from(custodyKeys)
      .where(and(eq(custodyKeys.organisationId, owner.id), eq(custodyKeys.purpose, purpose)));
    if (existing !== undefined) {
      report.push({ organisation, purpose, keyHash: existing.keyHash, outcome: "exists" });
    } else {
      const made = await generateKey(
        db,
        wrapper,
        options.random,
        { organisationId: owner.id, purpose },
        options.now,
      );
      await writeCustodyAudit(
        db,
        {
          action: "custody.key_created",
          outcome: "success",
          organisationId: owner.id,
          target: { type: "custody_key", id: made.keyId },
          details: { keyHash: made.keyHash, purpose },
        },
        options.now,
      );
      report.push({ organisation, purpose, keyHash: made.keyHash, outcome: "created" });
    }
  }
  for (const entry of report)
    options.print(
      `Custody key ${entry.organisation}/${entry.purpose}: ${entry.outcome}, key hash ${entry.keyHash}.`,
    );
  return report;
}
