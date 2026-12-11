import { z } from "zod";

import { api } from "./client";

/*
 * The exporter's activity feed: what happened to its titles, on-chain and off, newest first.
 * The other lists behind the dashboard are in `checks.ts`, `financing.ts` and `listings.ts`.
 *
 * The platform's feed (`GET /v1/events`) is oldest first unless `order=desc` is set, and a bill
 * number is never one of its fields. The stand-in still answers with `{ items }` newest first.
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

const HEX32 = /^[0-9a-f]{64}$/;

/** `GET /v1/events`: cursor, type, time, title and a closed `data` object. No bill number. */
const FeedEventSchema = z.object({
  cursor: z.string().min(1),
  type: z.string(),
  occurredAt: z.iso.datetime(),
  titleId: z.string().nullable().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

function txHashOf(data: Record<string, unknown> | undefined): string | undefined {
  const value = data?.txHash;
  return typeof value === "string" && HEX32.test(value) ? value : undefined;
}

/** One feed event, as the activity list draws it. A bill number is not on the feed. */
function fromFeed(event: z.infer<typeof FeedEventSchema>): ActivityEvent {
  const hash = txHashOf(event.data);
  const titleId = event.titleId != null && HEX32.test(event.titleId) ? event.titleId : undefined;
  return {
    id: event.cursor,
    type: event.type,
    at: event.occurredAt,
    ...(titleId === undefined ? {} : { titleId }),
    ...(hash === undefined ? {} : { txHash: hash }),
  };
}

export async function listRecentEvents(titleId?: string, signal?: AbortSignal): Promise<ActivityEvent[]> {
  const query = titleId
    ? `?order=desc&limit=${TITLE_ACTIVITY_LIMIT}&titleId=${encodeURIComponent(titleId)}`
    : `?order=desc&limit=${ACTIVITY_LIMIT}`;
  const body = await api<unknown>(`/v1/events${query}`, signal ? { signal } : {});
  // The platform answers `{ data }`. The stand-in answers `{ items }`, already newest first.
  if (typeof body === "object" && body !== null && "data" in body) {
    return z
      .object({ data: z.array(FeedEventSchema) })
      .parse(body)
      .data.map(fromFeed);
  }
  return z.object({ items: z.array(ActivityEventSchema) }).parse(body).items;
}
