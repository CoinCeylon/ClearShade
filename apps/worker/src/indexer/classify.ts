/*
 * What a title transaction did, read from the datum before it and the datum after it (issue #33,
 * step 5). The table is the issue's; a pair it does not list gives null, and the caller records
 * the new state without naming an event it would have to guess.
 *
 *   before     after                              event
 *   (none)     Active                             issued
 *   Active     Active, new holder                 transferred
 *   Active     Pledged                            pledged
 *   Pledged    Active, same holder                pledge_released
 *   Pledged    Active, new holder                 enforced
 *   Active or Pledged   Listed                    listed
 *   Listed     Active or Pledged, same holder     listing_cancelled
 *   Listed     Active, holder = buyer             sold
 *   Active     (token burned)                     surrendered
 */
import type { TitleDatum } from "@clearshade/cardano/codecs";

export type TitleEventKind =
  | "issued"
  | "transferred"
  | "pledged"
  | "pledge_released"
  | "enforced"
  | "listed"
  | "listing_cancelled"
  | "sold"
  | "surrendered";

/** `after` is null when the transaction burned the token. */
export function classify(before: TitleDatum | null, after: TitleDatum | null): TitleEventKind | null {
  if (after === null) return before?.status.kind === "Active" ? "surrendered" : null;
  const to = after.status.kind;
  if (before === null) return to === "Active" ? "issued" : null;
  const from = before.status.kind;
  const sameHolder = before.holder === after.holder;

  if (from === "Active") {
    if (to === "Active") return sameHolder ? null : "transferred";
    if (to === "Pledged") return sameHolder ? "pledged" : null;
    return sameHolder ? "listed" : null;
  }
  if (from === "Pledged") {
    if (to === "Active") return sameHolder ? "pledge_released" : "enforced";
    if (to === "Listed") return sameHolder ? "listed" : null;
    return null;
  }
  // from Listed
  if (to === "Listed") return null;
  if (sameHolder) return "listing_cancelled";
  if (to === "Active" && before.status.kind === "Listed" && after.holder === before.status.terms.buyer)
    return "sold";
  return null;
}

/** A datum as JSON: amounts and times, which are `bigint`, as decimal text. */
export function datumToJson(datum: unknown): unknown {
  if (typeof datum === "bigint") return datum.toString(10);
  if (Array.isArray(datum)) return datum.map(datumToJson);
  if (typeof datum === "object" && datum !== null)
    return Object.fromEntries(Object.entries(datum).map(([key, value]) => [key, datumToJson(value)]));
  return datum;
}
