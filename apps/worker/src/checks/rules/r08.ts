import { defectTermsIn, show } from "../normalise.js";
import { conclude, fail, pass, review, type Part } from "./support.js";
import type { Rule } from "./types.js";

/**
 * R08 (UCP 600 art. 27): the bill is clean. No clause declares defective goods or packaging (DAMAGED,
 * TORN, WET, STAINED, BROKEN, LEAKING, RUSTY, INSUFFICIENT PACKING). "SAID TO CONTAIN" and "SHIPPER'S
 * LOAD AND COUNT" are allowed (art. 26(b)).
 *
 * A grounded clause is searched in both its value and its source quote, so a value that leaves a word
 * out does not hide it. A clause that is not grounded can neither clear the bill nor fail it.
 */
export const r08: Rule = (ctx) => {
  const clauses = ctx.list("bill_of_lading", "clauses");
  if (clauses === undefined)
    return conclude("R08", [review("Not decided: the bill of lading's clauses were not read")], "");
  const parts = clauses.map((clause, index): Part => {
    if (clause.state !== "grounded")
      return review(
        `Not decided: bill_of_lading.clauses[${index}] is missing or not grounded in the document text`,
      );
    const defects = defectTermsIn(`${clause.value} ${clause.quote}`);
    return defects.length === 0
      ? pass()
      : fail(`Clause ${index + 1} ${show(clause.quote)} declares ${defects.join(", ")}`);
  });
  return conclude("R08", parts, "No clause on the bill of lading declares defective goods or packaging");
};
