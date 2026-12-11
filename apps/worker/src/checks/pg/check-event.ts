/**
 * `check.completed` on the platform's event feed (issue #42, with #33's `appendEvent`).
 *
 * `appendEvent` is passed in, by `start.ts` in the worker and by the tests, so that this file does not
 * import the platform. What is handed to it is built here, field by field, from the check's own IDs and
 * its outcome: nothing of a document, a report or an extraction can reach the feed through this.
 *
 * `appendEvent` then applies the feed's own rules before it writes: the data of `check.completed` must
 * be exactly `{ checkId, titleId, outcome }`, and no event may hold a title's salt, its bill number or
 * a bank's name. An event it refuses throws, and the report is not stored either.
 */
import type { CheckCompletedEvent } from "../store.js";
import type { AppendCheckEvent } from "./check-store.js";

/** An event as the platform's `appendEvent` takes it. */
export type FeedEvent = {
  audienceOrgId: string;
  type: string;
  titleId: string;
  subjectId: string;
  data: { checkId: string; titleId: string; outcome: "pass" | "fail" | "needs_review" };
};

/** The platform's `appendEvent`: it writes through the transaction it is given. */
export type AppendToFeed<Tx> = (tx: Tx, event: FeedEvent) => Promise<unknown>;

/** Appends `check.completed` for the exporter that ran the check, through the platform's `appendEvent`. */
export function checkCompletedAppender<Tx>(appendToFeed: AppendToFeed<Tx>): AppendCheckEvent<Tx> {
  return async (tx, event: CheckCompletedEvent) => {
    await appendToFeed(tx, {
      audienceOrgId: event.audienceOrgId,
      type: "check.completed",
      titleId: event.titleId,
      subjectId: event.subjectId,
      data: { checkId: event.data.checkId, titleId: event.data.titleId, outcome: event.data.outcome },
    });
  };
}
