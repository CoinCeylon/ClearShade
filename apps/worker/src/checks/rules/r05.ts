import { formatDay, parseIsoDate } from "../normalise.js";
import { conclude, fail, field, pass, readAll, unreadable, type Part } from "./support.js";
import type { Rule, RuleContext } from "./types.js";

const SHIPPED = field("bill_of_lading", "shippedOnBoardDate");
const LATEST = field("lc_terms", "latestShipmentDate");

function decide(ctx: RuleContext): Part {
  const both = readAll(ctx, [SHIPPED, LATEST]);
  if (!both.ok) return both.part;
  const shipped = parseIsoDate(both.fields[0].value);
  if (shipped === undefined) return unreadable(SHIPPED, "a YYYY-MM-DD date");
  const latest = parseIsoDate(both.fields[1].value);
  if (latest === undefined) return unreadable(LATEST, "a YYYY-MM-DD date");
  return shipped <= latest
    ? pass(`Shipped on ${formatDay(shipped)}, on or before the latest shipment date ${formatDay(latest)}`)
    : fail(`Shipped on ${formatDay(shipped)}, after the latest shipment date ${formatDay(latest)}`);
}

/** R05 (LC terms): the bill's shipped-on-board date is on or before the LC's latest shipment date. */
export const r05: Rule = (ctx) => {
  const part = decide(ctx);
  return conclude("R05", [part], part.note);
};
