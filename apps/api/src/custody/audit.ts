/*
 * Custody's audit rows (actor type `custody`): a key was made, a transaction was signed, a request
 * was refused. A row holds IDs, hashes and a reason code. Never a key, a data key, the master key
 * or a transaction.
 */
import { assertSafeDetails, type AuditDetails } from "../auth/audit.js";
import type { Db } from "../db/client.js";
import { auditLog } from "../db/schema.js";

export type CustodyAudit = {
  action: "custody.key_created" | "custody.signed" | "custody.refused";
  outcome: "success" | "denied";
  organisationId: string | null;
  /** The intent, or the key for `custody.key_created`. */
  target: { type: "custody_intent" | "custody_key" | "financing_request"; id: string } | null;
  details: AuditDetails;
  requestId?: string | undefined;
};

export async function writeCustodyAudit(db: Db, entry: CustodyAudit, now: Date): Promise<void> {
  assertSafeDetails(entry.details);
  await db.insert(auditLog).values({
    at: now,
    actorType: "custody",
    actorId: null,
    organisationId: entry.organisationId,
    action: entry.action,
    targetType: entry.target?.type ?? null,
    targetId: entry.target?.id ?? null,
    requestId: entry.requestId ?? null,
    outcome: entry.outcome,
    details: entry.details,
  });
}
