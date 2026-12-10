import { z } from "zod";

import { api } from "./client";

/*
 * The exporter's activity feed: what happened to its titles, on-chain and off, newest first.
 * The other lists behind the dashboard are in `checks.ts`, `financing.ts` and `listings.ts`.
 *
 * TODO(#33): DESIGN §8.2's event feed reads forward from a cursor. Reading the newest first, a
 * limit and a filter by title are the additions proposed on issues #35 and #45. Confirm them
 * against the OpenAPI when the feed lands.
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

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
/** A title's own page shows more of its history than the dashboard shows of everything. */
export const TITLE_ACTIVITY_LIMIT = 50;

export async function listRecentEvents(titleId?: string, signal?: AbortSignal): Promise<ActivityEvent[]> {
  const query = titleId
    ? `?order=desc&limit=${TITLE_ACTIVITY_LIMIT}&titleId=${encodeURIComponent(titleId)}`
    : `?order=desc&limit=${ACTIVITY_LIMIT}`;
  return z
    .object({ items: z.array(ActivityEventSchema) })
    .parse(await api<unknown>(`/v1/events${query}`, signal ? { signal } : {})).items;
}
