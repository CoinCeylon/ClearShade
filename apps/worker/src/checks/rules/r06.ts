import { formatDay, parseInteger, parseIsoDate } from "../normalise.js";
import {
  conclude,
  fail,
  field,
  notGrounded,
  pass,
  readAll,
  readRef,
  unreadable,
  type Part,
} from "./support.js";
import type { Rule, RuleContext } from "./types.js";

/** UCP 600 art. 14(c): 21 calendar days after shipment, unless the LC states its own period. */
export const DEFAULT_PRESENTATION_DAYS = 21;

const SHIPPED = field("bill_of_lading", "shippedOnBoardDate");
const PERIOD = field("lc_terms", "presentationPeriodDays");
const EXPIRY = field("lc_terms", "expiryDate");

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

function withinPeriod(ctx: RuleContext, presented: number): Part {
  const shippedRead = readAll(ctx, [SHIPPED]);
  if (!shippedRead.ok) return shippedRead.part;
  const shipped = parseIsoDate(shippedRead.fields[0].value);
  if (shipped === undefined) return unreadable(SHIPPED, "a YYYY-MM-DD date");

  const stated = readRef(ctx, PERIOD);
  if (stated.state === "ungrounded") return notGrounded([PERIOD]);
  let period = DEFAULT_PRESENTATION_DAYS;
  if (stated.state === "grounded") {
    const parsed = parseInteger(stated.value);
    if (parsed === undefined) return unreadable(PERIOD, "a whole number of days");
    period = parsed;
  }

  const elapsed = presented - shipped;
  if (elapsed > period)
    return fail(
      `Presented ${days(elapsed)} after shipment; ${
        stated.state === "grounded" ? "the LC allows" : "UCP 600 allows"
      } ${period}`,
    );
  return pass(
    elapsed >= 0
      ? `Presented ${days(elapsed)} after shipment`
      : `Presented on ${formatDay(presented)}, before the shipped-on-board date ${formatDay(shipped)}`,
  );
}

function beforeExpiry(ctx: RuleContext, presented: number): Part {
  const read = readAll(ctx, [EXPIRY]);
  if (!read.ok) return read.part;
  const expiry = parseIsoDate(read.fields[0].value);
  if (expiry === undefined) return unreadable(EXPIRY, "a YYYY-MM-DD date");
  return presented <= expiry
    ? pass()
    : fail(`Presented on ${formatDay(presented)}, after the LC expired on ${formatDay(expiry)}`);
}

/**
 * R06 (UCP 600 art. 14(c)): the presentation date is at most the shipment date plus the presentation
 * period (the LC's `presentationPeriodDays`, else 21), and at most the LC's expiry date. The presentation
 * date is the UTC date of the check, from the context: this rule reads no clock.
 */
export const r06: Rule = (ctx) => {
  const presented = parseIsoDate(ctx.presentationDate);
  if (presented === undefined) throw new RangeError("R06: the context has no valid presentation date");
  const period = withinPeriod(ctx, presented);
  return conclude("R06", [period, beforeExpiry(ctx, presented)], period.note);
};
