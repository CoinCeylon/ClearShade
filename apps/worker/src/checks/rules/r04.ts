import { InvalidBlNumber, normaliseBlNumber } from "@clearshade/shared";

import { normaliseCurrency, parseInteger, parseQuantity, show } from "../normalise.js";
import {
  conclude,
  fail,
  field,
  notGrounded,
  pass,
  readAll,
  readRef,
  unreadable,
  type FieldRef,
  type Part,
} from "./support.js";
import type { Rule, RuleContext } from "./types.js";

const BILL_NUMBER = field("bill_of_lading", "blNumber");

function billNumber(text: string): string | undefined {
  try {
    return normaliseBlNumber(text);
  } catch (error) {
    if (error instanceof InvalidBlNumber) return undefined;
    throw error;
  }
}

/** Two grounded fields that must agree. A conflict is reported with both source quotes. */
function agree<K>(
  ctx: RuleContext,
  what: string,
  a: readonly [FieldRef, string],
  b: readonly [FieldRef, string],
  key: (text: string) => K | undefined,
  expected: string,
): Part {
  const both = readAll(ctx, [a[0], b[0]]);
  if (!both.ok) return both.part;
  const [left, right] = both.fields;
  const leftKey = key(left.value);
  if (leftKey === undefined) return unreadable(a[0], expected);
  const rightKey = key(right.value);
  if (rightKey === undefined) return unreadable(b[0], expected);
  return leftKey === rightKey
    ? pass()
    : fail(`Conflicting ${what}: ${a[1]} shows ${show(left.quote)}, ${b[1]} shows ${show(right.quote)}`);
}

/** A B/L number on the invoice or packing list, if one is shown, is the bill's own. */
function billNumberShownOn(ctx: RuleContext, shown: FieldRef, document: string): Part {
  const read = readRef(ctx, shown);
  if (read.state === "absent") return pass();
  if (read.state === "ungrounded") return notGrounded([shown]);
  return agree(
    ctx,
    "B/L number",
    [shown, document],
    [BILL_NUMBER, "the bill of lading"],
    billNumber,
    "a bill of lading number",
  );
}

/**
 * R04 (UCP 600 art. 14(d)): no conflict across the documents. A B/L number shown on the invoice or the
 * packing list equals the bill's; packages and gross weight agree between the bill and the packing list;
 * one currency throughout.
 */
export const r04: Rule = (ctx) =>
  conclude(
    "R04",
    [
      billNumberShownOn(ctx, field("invoice", "blNumber"), "the invoice"),
      billNumberShownOn(ctx, field("packing_list", "blNumber"), "the packing list"),
      agree(
        ctx,
        "packages",
        [field("bill_of_lading", "packages"), "the bill of lading"],
        [field("packing_list", "packages"), "the packing list"],
        parseInteger,
        "a whole number",
      ),
      agree(
        ctx,
        "gross weight",
        [field("bill_of_lading", "grossWeightKg"), "the bill of lading"],
        [field("packing_list", "grossWeightKg"), "the packing list"],
        parseQuantity,
        "a plain decimal weight",
      ),
      agree(
        ctx,
        "currency",
        [field("invoice", "currency"), "the invoice"],
        [field("lc_terms", "currency"), "the LC"],
        normaliseCurrency,
        "a three-letter currency code",
      ),
    ],
    "B/L number, packages, gross weight and currency agree across the documents",
  );
