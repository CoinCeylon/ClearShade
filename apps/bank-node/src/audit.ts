/*
 * The audit log (DESIGN §13): who did what, when, on what. Rows are only ever added; the
 * database refuses to change or remove one (drizzle/0001_audit_append_only.sql).
 *
 * A row holds public facts: an action name, an officer or "system", a subject such as a loan ID
 * or a key hash, and a few details. It never holds a secret: an entry with a field named like
 * one, or with a value the scrubber knows, is refused before it reaches the database.
 */
import type { Db, Tx } from "./db/client.js";
import { auditLog } from "./db/schema.js";
import { SECRET_KEYS } from "./logging.js";
import type { Scrubber } from "./scrubber.js";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type AuditEntry = {
  /** An officer's ID, or "system". */
  actor: string;
  /** A dotted name: `officer.sign_in`, `one_time_key.allocate`, `one_time_key.sign`. */
  action: string;
  subject?: string;
  detail?: Record<string, Json>;
  requestId?: string;
};

export type Audit = (entry: AuditEntry, tx?: Tx) => Promise<void>;

const FORBIDDEN = new Set<string>(SECRET_KEYS);

/** The first field name in `value`, at any depth, that names a secret. */
function forbiddenField(value: Json | undefined): string | undefined {
  if (value === null || value === undefined || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = forbiddenField(item);
      if (found) return found;
    }
    return undefined;
  }
  for (const [name, item] of Object.entries(value)) {
    if (FORBIDDEN.has(name)) return name;
    const found = forbiddenField(item);
    if (found) return found;
  }
  return undefined;
}

/** The audit writer of a node. Pass `tx` to write the row in the caller's transaction. */
export function createAudit(db: Db, scrubber: Scrubber): Audit {
  return async (entry, tx) => {
    const field = forbiddenField(entry.detail);
    if (field !== undefined) throw new Error(`an audit entry may not have a field named ${field}`);
    if (scrubber.holds(JSON.stringify(entry))) throw new Error("an audit entry may not hold secret material");
    await (tx ?? db).insert(auditLog).values({
      actor: entry.actor,
      action: entry.action,
      subject: entry.subject ?? null,
      detail: entry.detail ?? {},
      requestId: entry.requestId ?? null,
    });
  };
}
