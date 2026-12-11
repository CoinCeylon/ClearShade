/*
 * GET /v1/events: the event feed (issue #33, DESIGN §8.1 "Events", §8.2).
 *
 * A caller reads the events addressed to its own organisation, oldest first, and nothing else:
 * the organisation comes from the session or the API key, never from the request. Bank nodes and
 * the simulators poll it; a key needs the scope `events:read`.
 *
 *   GET /v1/events                 the first page, from the beginning
 *   GET /v1/events?after=<cursor>  what came after the event with that cursor
 *
 * A cursor is opaque: pass back `nextCursor`, or the `cursor` of the last event handled. When a
 * page is empty, `nextCursor` is the `after` that was sent (null if none was), so a poller always
 * has a cursor to send next.
 */
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";

import { events } from "../../db/schema.js";
import { problemResponses, unauthenticated, validationError } from "../../errors.js";

export const EVENTS_DEFAULT_LIMIT = 100;
export const EVENTS_MAX_LIMIT = 500;

/** The cursor of an event: its ID in decimal, as base64url. Opaque to callers. */
export const encodeCursor = (id: bigint): string => Buffer.from(id.toString(10)).toString("base64url");

/** The ID in a cursor, or undefined if the text is not a cursor this API made. */
export function decodeCursor(cursor: string): bigint | undefined {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(cursor)) return undefined;
  const text = Buffer.from(cursor, "base64url").toString("latin1");
  // No sign, no leading zero, at most what a bigserial holds: one cursor for one ID.
  if (!/^(0|[1-9][0-9]{0,18})$/.test(text)) return undefined;
  const id = BigInt(text);
  if (id > 9_223_372_036_854_775_807n || encodeCursor(id) !== cursor) return undefined;
  return id;
}

const EventsQuery = z.strictObject({
  after: z
    .string()
    .max(32)
    .optional()
    .describe("A cursor from an earlier answer. Events after it are returned. Left out: from the beginning."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(EVENTS_MAX_LIMIT)
    .default(EVENTS_DEFAULT_LIMIT)
    .describe(`How many events at most: 1 to ${EVENTS_MAX_LIMIT}.`),
});

const FeedEvent = z.strictObject({
  cursor: z.string().describe("Send it as `after` to read what follows this event."),
  type: z.string().describe("What happened: `title.pledged`, `transaction.confirmed`, `check.completed`."),
  occurredAt: z.iso.datetime().describe("When the platform recorded the event."),
  titleId: z.string().nullable().describe("The title the event is about, if it is about one."),
  data: z
    .record(z.string(), z.unknown())
    .describe(
      "IDs and public fields. Never an amount, and never a salt except to the bank an exporter chose.",
    ),
});

const EventsPage = z
  .strictObject({
    data: z.array(FeedEvent),
    nextCursor: z
      .string()
      .nullable()
      .describe("The cursor to send next: that of the last event here, or the one sent if there is none."),
  })
  .describe("The caller's organisation's events after the cursor, oldest first.");

export const eventRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;

  app.get(
    "/events",
    {
      config: { permission: "events:read" },
      schema: {
        tags: ["Events"],
        summary:
          "The event feed of the caller's organisation, cursor-based. Bank nodes and simulators poll it.",
        security: [{ session: [] }, { apiKey: [] }],
        querystring: EventsQuery,
        response: { 200: EventsPage, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind === "public") throw unauthenticated();
      const { after, limit } = request.query;
      let afterId = 0n;
      if (after !== undefined) {
        const id = decodeCursor(after);
        if (id === undefined)
          throw validationError([{ path: "after", message: "not a cursor of this feed" }]);
        afterId = id;
      }

      // The organisation is the caller's own. There is no parameter that names another.
      const rows = await db
        .select({
          id: events.id,
          type: events.type,
          titleId: events.titleId,
          data: events.data,
          createdAt: events.createdAt,
        })
        .from(events)
        .where(and(eq(events.audienceOrgId, principal.organisationId), gt(events.id, afterId)))
        .orderBy(asc(events.id))
        .limit(limit);

      const data = rows.map((row) => ({
        cursor: encodeCursor(row.id),
        type: row.type,
        occurredAt: row.createdAt.toISOString(),
        titleId: row.titleId,
        data: row.data as Record<string, unknown>,
      }));
      return { data, nextCursor: data.at(-1)?.cursor ?? after ?? null };
    },
  );
  done();
};
