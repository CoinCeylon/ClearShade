/*
 * GET /v1/events: the event feed (issue #33, DESIGN §8.1 "Events", §8.2).
 *
 * A caller reads the events addressed to its own organisation, oldest first, and nothing else:
 * the organisation comes from the session or the API key, never from the request. Bank nodes and
 * the simulators poll it; a key needs the scope `events:read`.
 *
 *   GET /v1/events                         the first page, from the beginning, oldest first
 *   GET /v1/events?after=<cursor>          what came after that event (how a bank node polls)
 *   GET /v1/events?order=desc              the newest first, for a person's own screen
 *   GET /v1/events?order=desc&before=<cursor>  older than that event
 *   GET /v1/events?titleId=<id>            only events about that title
 *
 * A cursor is opaque: pass back `nextCursor`, or the `cursor` of the last event handled. When a
 * page is empty, `nextCursor` is the `after` that was sent (null if none was), so a poller always
 * has a cursor to send next.
 */
import { TitleId } from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";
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
  before: z
    .string()
    .max(32)
    .optional()
    .describe("With `order=desc`: events older than this cursor. Left out: the newest."),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(EVENTS_MAX_LIMIT)
    .default(EVENTS_DEFAULT_LIMIT)
    .describe(`How many events at most: 1 to ${EVENTS_MAX_LIMIT}.`),
  order: z
    .enum(["asc", "desc"])
    .default("asc")
    .describe("`asc` reads forward from `after`, which is how a node polls. `desc` reads the newest first."),
  titleId: TitleId.optional().describe("Only events about this title."),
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
      .describe(
        "The cursor of the last event on this page. Send it as `after` when reading forward, or as `before` when reading the newest first. When the page is empty it is the cursor that was sent, or null.",
      ),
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
      const { after, before, limit, order, titleId } = request.query;
      // The two directions do not share a cursor: `after` walks forward, `before` walks back.
      if (order === "desc" && after !== undefined)
        throw validationError([
          { path: "after", message: "reads forward; leave it out, or send before, to read the newest first" },
        ]);
      if (order === "asc" && before !== undefined)
        throw validationError([
          { path: "before", message: "is for reading the newest first; send after to read forward" },
        ]);
      const cursorText = order === "desc" ? before : after;
      let bound: bigint | undefined;
      if (cursorText !== undefined) {
        const id = decodeCursor(cursorText);
        if (id === undefined)
          throw validationError([
            { path: order === "desc" ? "before" : "after", message: "not a cursor of this feed" },
          ]);
        bound = id;
      }
      // Reading forward still starts after 0, so a cursor of 0 means "from the beginning".
      const newerThan = order === "desc" ? undefined : (bound ?? 0n);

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
        .where(
          and(
            eq(events.audienceOrgId, principal.organisationId),
            titleId === undefined ? undefined : eq(events.titleId, titleId),
            newerThan === undefined ? undefined : gt(events.id, newerThan),
            order === "desc" && bound !== undefined ? lt(events.id, bound) : undefined,
          ),
        )
        .orderBy(order === "desc" ? desc(events.id) : asc(events.id))
        .limit(limit);

      const data = rows.map((row) => ({
        cursor: encodeCursor(row.id),
        type: row.type,
        occurredAt: row.createdAt.toISOString(),
        titleId: row.titleId,
        data: row.data as Record<string, unknown>,
      }));
      const sent = order === "desc" ? (before ?? null) : (after ?? null);
      return { data, nextCursor: data.at(-1)?.cursor ?? sent };
    },
  );
  done();
};
