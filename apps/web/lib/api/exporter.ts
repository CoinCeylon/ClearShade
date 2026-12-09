import { z } from "zod";

import { api } from "./client";

/*
 * The lists behind the exporter's dashboard: document checks, financing requests, sales and recent
 * activity, each for the caller's own organisation.
 *
 * TODO(#32, #43): DESIGN §8.2 has no list endpoint for checks or financing requests, and its event
 * feed only reads forward. These are the shapes proposed on issue #35. Confirm them against the
 * OpenAPI when the API lands.
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const list = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) });
const withSignal = (signal?: AbortSignal) => (signal ? { signal } : {});

/* Document checks: the latest one for each title. */

export const CHECK_OUTCOMES = ["pass", "fail", "review"] as const;
export type CheckOutcome = (typeof CHECK_OUTCOMES)[number];

export const CheckSummarySchema = z.object({
  id: z.string(),
  titleId: hex32,
  blNumber: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  /** Decided by the rules engine, never by the model (DESIGN §10.1). Absent until the check is done. */
  outcome: z.enum(CHECK_OUTCOMES).optional(),
  createdAt: z.iso.datetime(),
});
export type CheckSummary = z.infer<typeof CheckSummarySchema>;

export async function listChecks(signal?: AbortSignal): Promise<CheckSummary[]> {
  return list(CheckSummarySchema).parse(await api<unknown>("/v1/checks", withSignal(signal))).items;
}

/* Financing requests. The platform keeps which bank was asked and the status; never an amount. */

export const FINANCING_STATUSES = ["sent", "received", "approved", "declined"] as const;
export type FinancingStatus = (typeof FINANCING_STATUSES)[number];

export const FinancingRequestSchema = z.object({
  id: z.string(),
  titleId: hex32,
  blNumber: z.string(),
  bank: z.object({ id: z.string(), name: z.string() }),
  status: z.enum(FINANCING_STATUSES),
  createdAt: z.iso.datetime(),
});
export type FinancingRequest = z.infer<typeof FinancingRequestSchema>;

export async function listFinancingRequests(signal?: AbortSignal): Promise<FinancingRequest[]> {
  return list(FinancingRequestSchema).parse(await api<unknown>("/v1/financing-requests", withSignal(signal)))
    .items;
}

/* Sales: the listings this organisation made. */

export const LISTING_STATUSES = ["awaiting_lender", "open", "sold", "cancelled", "expired"] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export const ListingSummarySchema = z.object({
  id: z.string(),
  titleId: hex32,
  blNumber: z.string(),
  /** A: the buyer's bank releases the title. B: the buyer pays on Cardano and receives it at once. */
  mode: z.enum(["A", "B"]),
  status: z.enum(LISTING_STATUSES),
  buyer: z.object({ name: z.string() }).optional(),
  expiresAt: z.iso.datetime().optional(),
});
export type ListingSummary = z.infer<typeof ListingSummarySchema>;

export async function listOwnListings(signal?: AbortSignal): Promise<ListingSummary[]> {
  return list(ListingSummarySchema).parse(await api<unknown>("/v1/listings?seller=me", withSignal(signal)))
    .items;
}

/* Recent activity, newest first. */

export const ActivityEventSchema = z.object({
  id: z.string(),
  /** Such as "title.pledged". A type this app does not know is left out of the list, not an error. */
  type: z.string(),
  at: z.iso.datetime(),
  titleId: hex32.optional(),
  blNumber: z.string().optional(),
  txHash: hex32.optional(),
});
export type ActivityEvent = z.infer<typeof ActivityEventSchema>;

export const ACTIVITY_LIMIT = 10;

export async function listRecentEvents(signal?: AbortSignal): Promise<ActivityEvent[]> {
  return list(ActivityEventSchema).parse(
    await api<unknown>(`/v1/events?order=desc&limit=${ACTIVITY_LIMIT}`, withSignal(signal)),
  ).items;
}
