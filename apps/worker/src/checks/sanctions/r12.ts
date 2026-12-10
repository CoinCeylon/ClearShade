/**
 * R12: no potential sanctions match on the parties or the vessel (issue #59, DESIGN §10.1 step 5).
 *
 * A potential match is for a person to review. R12 never fails a check, and never passes one it could
 * not screen in full: a name that is not grounded, not in Latin letters, or too long to be a name is
 * reported as not screened.
 */
import type { CheckReport } from "@clearshade/shared";

import { show } from "../normalise.js";
import { field, nameOf, readRef, type FieldRef } from "../rules/support.js";
import type { Rule, RuleContext, RuleResult } from "../rules/types.js";
import type { SanctionsMatch } from "./match.js";
import { imoNumberIn, MAX_NAME_LENGTH, normaliseName, orderParty } from "./normalise.js";

type Party = { ref: FieldRef; vessel?: true; toOrder?: true };

/** The names that are screened. A consignee or notify party "to order of X" is screened as X. */
export const SCREENED_PARTIES: readonly Party[] = [
  { ref: field("invoice", "seller") },
  { ref: field("invoice", "buyer") },
  { ref: field("bill_of_lading", "shipper") },
  { ref: field("bill_of_lading", "consignee"), toOrder: true },
  { ref: field("bill_of_lading", "notifyParty"), toOrder: true },
  { ref: field("bill_of_lading", "carrierName") },
  { ref: field("bill_of_lading", "vessel"), vessel: true },
  { ref: field("lc_terms", "applicant") },
  { ref: field("lc_terms", "beneficiary") },
];

export type FieldMatch = {
  field: string;
  match: SanctionsMatch;
  /** Where the listed name was found: in the value, in the words it was read from, or as an IMO number. */
  found: "value" | "quote" | "imo";
};

export type Screening = {
  /** The version of the lists that were used, or null when no list is configured. */
  listsVersion: string | null;
  threshold: number | null;
  /** How many names were screened in full. */
  screened: number;
  matches: FieldMatch[];
  /** One line for each name that could not be screened, saying why. */
  unscreened: string[];
};

/**
 * Screens the nine names. Pure: the same context gives the same result, and nothing but the list in the
 * context is read.
 */
export function screenParties(ctx: RuleContext): Screening {
  const list = ctx.sanctions;
  if (list === null)
    return {
      listsVersion: null,
      threshold: null,
      screened: 0,
      matches: [],
      unscreened: ["not screened: no sanctions list is configured"],
    };

  const matches: FieldMatch[] = [];
  const unscreened: string[] = [];
  let screened = 0;
  for (const party of SCREENED_PARTIES) {
    const name = nameOf(party.ref);
    const read = readRef(ctx, party.ref);
    if (read.state === "ungrounded") {
      unscreened.push(`not screened: ${name} not grounded`);
      continue;
    }
    if (read.state === "absent") {
      unscreened.push(`not screened: ${name} not stated`);
      continue;
    }

    const found = new Map<string, FieldMatch>();
    const note = (match: SanctionsMatch, where: FieldMatch["found"]) => {
      const key = `${match.source}\u0000${match.id}`;
      if (!found.has(key)) found.set(key, { field: name, match, found: where });
    };

    if (party.vessel) {
      const imo = imoNumberIn(read.value) ?? imoNumberIn(read.quote);
      if (imo !== undefined) for (const match of list.screenImo(imo)) note(match, "imo");
    }

    const stated = normaliseName(read.value, { vessel: party.vessel === true });
    const value = party.toOrder ? orderParty(stated) : stated;
    // The words the value was read from are searched too, so a value that leaves part of a name out
    // does not hide it.
    const quote = normaliseName(read.quote);
    let complete = true;
    if (value.spaced.length > MAX_NAME_LENGTH) {
      unscreened.push(`not screened: ${name} is too long to be compared as a name`);
      complete = false;
    } else if (value.tokens.length === 0 && stated.tokens.length === 0) {
      unscreened.push(`not screened: ${name} has no letters or digits`);
      complete = false;
    } else {
      // An empty value here is a bare "to order": it names nobody, and there is nothing to screen.
      for (const match of list.screen(value)) note(match, "value");
    }
    for (const match of list.screenWords(quote.tokens)) note(match, "quote");
    if (complete && (value.foreign || quote.foreign)) {
      unscreened.push(`not screened: ${name} has letters outside the Latin alphabet`);
      complete = false;
    }

    matches.push(...found.values());
    if (complete) screened += 1;
  }
  return { listsVersion: list.listsVersion, threshold: list.threshold, screened, matches, unscreened };
}

const MAX_LINES = 8;

function matchLine({ field: where, match, found }: FieldMatch): string {
  const how =
    found === "imo"
      ? "IMO number"
      : found === "quote"
        ? "in the source quote"
        : `score ${match.score.toFixed(3)}`;
  return `${where} matches ${show(match.listedName)} (${match.source} ${show(match.id)}, ${how})`;
}

/** The rule's result from a screening. Never `fail`. */
export function r12Result(screening: Screening): RuleResult {
  const lines = [...screening.matches.map(matchLine), ...screening.unscreened];
  if (lines.length === 0)
    return {
      id: "R12",
      result: "pass",
      detail: `No potential match for ${screening.screened} names against lists ${screening.listsVersion ?? ""} (threshold ${screening.threshold ?? ""})`,
    };
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > shown.length) shown.push(`and ${lines.length - shown.length} more`);
  const lists = screening.listsVersion === null ? "" : ` Lists ${screening.listsVersion}.`;
  const lead = screening.matches.length > 0 ? "Potential sanctions match, for a person to review: " : "";
  return { id: "R12", result: "needs_review", detail: `${lead}${shown.join("; ")}.${lists}` };
}

export const r12: Rule = (ctx) => r12Result(screenParties(ctx));

/**
 * The report's `sanctions` member. `clear` is said only when every name was screened and none matched,
 * and never when R12 itself did not pass.
 */
export function sanctionsOf(
  screening: Screening,
  r12Outcome: RuleResult["result"],
): CheckReport["sanctions"] {
  if (screening.matches.length > 0 && screening.listsVersion !== null)
    return { result: "potential_match", listsVersion: screening.listsVersion };
  if (screening.unscreened.length === 0 && screening.listsVersion !== null && r12Outcome === "pass")
    return { result: "clear", listsVersion: screening.listsVersion };
  return { result: "not_screened", listsVersion: null };
}
