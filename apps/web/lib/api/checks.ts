import { CheckReport as SharedCheckReport } from "@clearshade/shared";
import { z } from "zod";

import { api, post } from "./client";
import { DOCUMENT_TYPES } from "./documents";

/*
 * The AI document check (DESIGN §10): started for a title, then read until it is done.
 *
 * TODO(#41, #42): `POST /v1/titles/{id}/checks` and `GET /v1/checks/{id}` are theirs. The list by
 * title, the status names and the shape of `extraction` are the ones proposed on issue #45.
 * Confirm them against the OpenAPI when #42 lands.
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const CHECK_STATUSES = ["queued", "extracting", "extracted", "completed", "failed"] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];
/** States a check never leaves. Polling stops at one of these. */
export const FINAL_CHECK_STATUSES: readonly CheckStatus[] = ["completed", "failed"];

/** The API's worker runs for a few seconds; a check that is not done is asked about this often. */
export const CHECK_POLL_MS = 3000;

export const CHECK_OUTCOMES = ["pass", "fail", "needs_review"] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

export const CheckSummarySchema = z.object({
  id: z.string(),
  titleId: hex32,
  blNumber: z.string().optional(),
  status: z.enum(CHECK_STATUSES),
  /** Decided by the rules engine, never by the model (DESIGN §10.1). Absent until the check is done. */
  outcome: z.enum(CHECK_OUTCOMES).optional(),
  createdAt: z.iso.datetime(),
});
export type CheckSummary = z.infer<typeof CheckSummarySchema>;

/** How one document read. Not part of the signed report. */
export const DOCUMENT_READ_STATUSES = [
  "extracted",
  "needs_human_review",
  "needs_human_confirmation",
] as const;

export const CheckSchema = CheckSummarySchema.extend({
  /**
   * The signed report, kept exactly as the API sent it: its hash is worked out from this value, so
   * nothing may be added to it, dropped from it or reordered inside it.
   */
  report: z.unknown().optional(),
  reportHash: hex32.optional(),
  /** Ed25519: 64 bytes in hexadecimal. */
  signature: z
    .string()
    .regex(/^[0-9a-f]{128}$/)
    .optional(),
  /** The checker's key the platform says signed it: 32 bytes in hexadecimal. */
  publicKey: hex32.optional(),
  rulesetVersion: z.string().optional(),
  model: z.string().optional(),
  extraction: z
    .object({
      documents: z.array(
        z.object({
          type: z.enum(DOCUMENT_TYPES),
          status: z.enum(DOCUMENT_READ_STATUSES),
          /** Text in the document that addressed its reader. Shown as text, never obeyed. */
          suspectedInstructions: z.array(z.object({ quote: z.string(), page: z.number().int() })).default([]),
        }),
      ),
    })
    .optional(),
});
export type Check = z.infer<typeof CheckSchema>;

/**
 * The report's shape (DESIGN §10.4), from the shared schema. One field is loosened: #42 sends
 * `sanctions.listsVersion: null` until screening exists, and the shared schema asks for text.
 */
export const CheckReportSchema = SharedCheckReport.extend({
  sanctions: z
    .object({
      result: z.enum(["clear", "potential_match", "not_screened"]),
      listsVersion: z.string().nullable(),
    })
    .optional(),
});
export type CheckReport = z.infer<typeof CheckReportSchema>;

/** The report in a form the page can draw, or null when it is not the shape this app knows. */
export function readReport(report: unknown): CheckReport | null {
  const parsed = CheckReportSchema.safeParse(report);
  return parsed.success ? parsed.data : null;
}

/** Starts a check on the latest document of each type. All four must be uploaded. */
export async function startCheck(titleId: string, idempotencyKey: string): Promise<{ checkId: string }> {
  return z
    .object({ checkId: z.string() })
    .parse(await post<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/checks`, {}, { idempotencyKey }));
}

export async function getCheck(id: string, signal?: AbortSignal): Promise<Check> {
  return CheckSchema.parse(
    await api<unknown>(`/v1/checks/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}

/** With a title: every check of that title, newest first. Without: the latest check of each title. */
export async function listChecks(titleId?: string, signal?: AbortSignal): Promise<CheckSummary[]> {
  const query = titleId ? `?titleId=${encodeURIComponent(titleId)}` : "";
  return z
    .object({ items: z.array(CheckSummarySchema) })
    .parse(await api<unknown>(`/v1/checks${query}`, signal ? { signal } : {})).items;
}
