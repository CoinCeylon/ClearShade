/*
 * The audit trail (DESIGN §13): who did what, when, with what result. Rows go to `audit_log`,
 * which nothing can change or remove.
 *
 *   await audit(request, "api-key.create", { type: "api_key", id }, "success", { name });
 *
 * `details` holds names, IDs and reasons. Never a password, a token, a key, a cookie, a bill number
 * or an amount: `assertSafeDetails` refuses a detail whose name or value looks like one.
 */
import type { FastifyRequest } from "fastify";

import type { Db } from "../db/client.js";
import { auditLog } from "../db/schema.js";
import type { Principal } from "./principal.js";

export type AuditOutcome = (typeof auditLog.$inferInsert)["outcome"];
export type AuditTarget = { type: string; id?: string | undefined } | undefined;
export type AuditDetails = Record<string, string | number | boolean | null | readonly string[]>;

const FORBIDDEN_NAME =
  /pass(word|phrase)?|secret|token|cookie|authori[sz]ation|api[-_]?key|^key$|private|seed|mnemonic|pepper|salt|nonce|bl[-_]?number|amount/i;
const FORBIDDEN_VALUE = /cs_(?:test|live)_[A-Za-z0-9_-]{5,}|\$argon2/;

/** Throws if a detail could hold a secret. A programming error, found by tests, not by users. */
export function assertSafeDetails(details: AuditDetails): void {
  for (const [name, value] of Object.entries(details)) {
    if (FORBIDDEN_NAME.test(name)) throw new Error(`audit details must not include "${name}"`);
    for (const text of Array.isArray(value) ? value : [value])
      if (typeof text === "string" && FORBIDDEN_VALUE.test(text))
        throw new Error(`audit detail "${name}" looks like a secret`);
  }
}

type Actor = {
  type: (typeof auditLog.$inferInsert)["actorType"];
  id: string | null;
  organisationId: string | null;
};

function actorOf(principal: Principal | undefined): Actor {
  if (principal?.kind === "user")
    return { type: "user", id: principal.userId, organisationId: principal.organisationId };
  if (principal?.kind === "api_key")
    return { type: "api_key", id: principal.apiKeyId, organisationId: principal.organisationId };
  // Nobody is signed in (a failed sign-in, for one): the platform records it on its own account.
  return { type: "system", id: null, organisationId: null };
}

export type AuditEntry = {
  action: string;
  target?: AuditTarget;
  outcome: AuditOutcome;
  details?: AuditDetails;
  /** For an action whose actor is not the request's principal yet (a sign-in that just succeeded). */
  actor?: { userId: string; organisationId: string };
};

/** Writes one audit row for a request. Throws if it cannot be written. */
export async function writeAudit(
  db: Db,
  request: FastifyRequest,
  entry: AuditEntry,
  now: Date,
): Promise<void> {
  const details = entry.details ?? {};
  assertSafeDetails(details);
  const actor: Actor =
    entry.actor === undefined
      ? actorOf(request.principal)
      : { type: "user", id: entry.actor.userId, organisationId: entry.actor.organisationId };
  await db.insert(auditLog).values({
    at: now,
    actorType: actor.type,
    actorId: actor.id,
    organisationId: actor.organisationId,
    action: entry.action,
    targetType: entry.target?.type ?? null,
    targetId: entry.target?.id ?? null,
    requestId: request.id,
    ip: request.ip,
    outcome: entry.outcome,
    details,
  });
}

/** `audit(req, action, target, outcome, details)`: the form the endpoints use. */
export function audit(
  request: FastifyRequest,
  action: string,
  target: AuditTarget,
  outcome: AuditOutcome,
  details: AuditDetails = {},
): Promise<void> {
  const { db, now } = request.server.deps;
  return writeAudit(db, request, { action, target, outcome, details }, now?.() ?? new Date());
}
