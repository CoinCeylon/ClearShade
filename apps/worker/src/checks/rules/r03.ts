import { show, significantWords, words } from "../normalise.js";
import { conclude, field, pass, readAll, review, type Part } from "./support.js";
import type { Rule, RuleContext } from "./types.js";

function decide(ctx: RuleContext): Part {
  const both = readAll(ctx, [field("lc_terms", "goodsDescription"), field("invoice", "goodsDescription")]);
  if (!both.ok) return both.part;
  const [lc, invoice] = both.fields;
  const wanted = significantWords(lc.value);
  if (wanted.length === 0) return review("Not decided: the LC goods description has no significant words");
  const present = new Set(words(invoice.value));
  const absent = wanted.filter((word) => !present.has(word));
  return absent.length === 0
    ? pass()
    : review(`Words of the LC goods description not on the invoice: ${show(absent.join(", "))}`);
}

/**
 * R03 (UCP 600 art. 18(c)): every significant word of the LC's goods description appears in the
 * invoice's. Whether two descriptions correspond is a judgement, so this rule never fails: a word that
 * is not found goes to a person.
 */
export const r03: Rule = (ctx) =>
  conclude("R03", [decide(ctx)], "Every significant word of the LC goods description is on the invoice");
