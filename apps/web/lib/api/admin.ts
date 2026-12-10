import { z } from "zod";

import { api } from "./client";

/*
 * What the consortium admin reads from the platform (issue #57). Every call here is for the admin
 * role only; the API answers 403 to anyone else.
 *
 * TODO(#32, #15): none of these calls is in DESIGN §8.2. The shapes below are proposed on issue
 * #57 and answered by the stand-in. Confirm them against the OpenAPI when the platform has them.
 *
 *   GET /v1/admin/members                the organisations behind the registry's keys
 *   GET /v1/admin/midnight-members       the member leaves of the financing registry on Midnight
 *   GET /v1/admin/health                 readiness, jobs and the fee sponsor
 *   GET /v1/admin/audit-log              who did what, newest first, by cursor
 */

const keyHash = z.string().regex(/^[0-9a-f]{56}$/);
const hash32 = z.string().regex(/^[0-9a-f]{64}$/);

/* Members */

export const MEMBER_KINDS = ["carrier", "bank", "admin"] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** Who the platform says holds one of the registry's keys. Cardano holds the key, never the name. */
export const MemberNameSchema = z.object({
  keyHash,
  kind: z.enum(MEMBER_KINDS),
  name: z.string().min(1).max(200),
});
export type MemberName = z.infer<typeof MemberNameSchema>;

export async function listMemberNames(signal?: AbortSignal): Promise<MemberName[]> {
  const answer = await api<unknown>("/v1/admin/members", signal ? { signal } : {});
  return z.object({ items: z.array(MemberNameSchema) }).parse(answer).items;
}

export const MidnightMembersSchema = z.object({
  /** The Midnight network the contract is on: "preview". */
  network: z.string().min(1).max(40),
  contractAddress: z.string().min(1).max(200),
  leaves: z.array(
    z.object({
      index: z.number().int().min(0),
      /** The leaf as the public ledger holds it. A removed member's leaf is all zeros. */
      leafHash: hash32,
      removed: z.boolean(),
    }),
  ),
  /** The block the indexer had reached when it was asked. */
  blockHeight: z.number().int().min(0).optional(),
  readAt: z.iso.datetime().optional(),
});
export type MidnightMembers = z.infer<typeof MidnightMembersSchema>;

export async function getMidnightMembers(signal?: AbortSignal): Promise<MidnightMembers> {
  return MidnightMembersSchema.parse(
    await api<unknown>("/v1/admin/midnight-members", signal ? { signal } : {}),
  );
}

/* Health */

export const HEALTH_STATES = ["ok", "degraded", "down"] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export const HealthSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** One entry per thing the platform depends on: the database, Blockfrost, the proof server, the Midnight indexer. */
  dependencies: z.array(
    z.object({
      name: z.string().min(1).max(80),
      state: z.enum(HEALTH_STATES),
      /** In the platform's words: "answered in 41 ms", "connection refused". */
      detail: z.string().max(300).optional(),
    }),
  ),
  indexer: z
    .object({
      lastIndexedBlock: z.number().int().min(0),
      tip: z.number().int().min(0),
    })
    .optional(),
  jobs: z.object({ open: z.number().int().min(0), failed: z.number().int().min(0) }).optional(),
  feeSponsor: z
    .object({
      address: z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/),
      lovelace: z.string().regex(/^\d{1,20}$/),
      /** Below this the platform raises its low-balance alert. */
      lowBelowLovelace: z.string().regex(/^\d{1,20}$/),
    })
    .optional(),
  lastConfirmedTransaction: z
    .object({
      id: z.string(),
      purpose: z.string(),
      txHash: hash32.optional(),
      confirmedAt: z.iso.datetime(),
    })
    .optional(),
});
export type Health = z.infer<typeof HealthSchema>;

export async function getHealth(signal?: AbortSignal): Promise<Health> {
  return HealthSchema.parse(await api<unknown>("/v1/admin/health", signal ? { signal } : {}));
}

/* Audit log */

export const AuditEntrySchema = z.object({
  id: z.string(),
  at: z.iso.datetime(),
  /** A person, an API key or a part of the platform itself. */
  actor: z.object({ name: z.string(), organisation: z.string().optional() }),
  /** A short name for what was done: "title.issue", "registry.update.build". */
  action: z.string().min(1).max(80),
  /** What it was done to, in words: "Bill SOLU2611280031". */
  target: z.string().max(200).optional(),
  /** The platform's transaction, when the action made one. */
  transactionId: z.string().optional(),
  txHash: hash32.optional(),
  /** Names of the fields the platform left out of this entry. Their values never reach the browser. */
  redacted: z.array(z.string().max(80)).default([]),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const AuditPageSchema = z.object({
  items: z.array(AuditEntrySchema),
  nextCursor: z.string().nullable().optional(),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;

export type AuditFilter = {
  actor?: string;
  organisation?: string;
  action?: string;
  /** Calendar days, YYYY-MM-DD, both included, in UTC. */
  from?: string;
  to?: string;
};

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The filter as the API's query: only the parts that are set, and a day only in the right form. */
export function auditQuery(filter: AuditFilter, cursor?: string): URLSearchParams {
  const query = new URLSearchParams();
  const text = (name: "actor" | "organisation" | "action") => {
    const value = filter[name]?.trim();
    if (value) query.set(name, value.slice(0, 200));
  };
  text("actor");
  text("organisation");
  text("action");
  if (filter.from && DAY.test(filter.from)) query.set("from", `${filter.from}T00:00:00.000Z`);
  if (filter.to && DAY.test(filter.to)) query.set("to", `${filter.to}T23:59:59.999Z`);
  if (cursor) query.set("cursor", cursor);
  return query;
}

export async function listAuditLog(
  filter: AuditFilter,
  cursor?: string,
  signal?: AbortSignal,
): Promise<AuditPage> {
  const query = auditQuery(filter, cursor).toString();
  return AuditPageSchema.parse(
    await api<unknown>(`/v1/admin/audit-log${query ? `?${query}` : ""}`, signal ? { signal } : {}),
  );
}
