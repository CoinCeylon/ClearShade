import { partyKey } from "../normalise.js";
import { compareFields, conclude, field } from "./support.js";
import type { Rule } from "./types.js";

const parties = { key: partyKey, expected: "a party name" } as const;

/** R10 (LC terms): the bill's consignee and notify party are the LC's, after party normalisation. */
export const r10: Rule = (ctx) =>
  conclude(
    "R10",
    [
      compareFields(ctx, field("bill_of_lading", "consignee"), field("lc_terms", "consignee"), {
        ...parties,
        labels: ["B/L consignee", "LC consignee"],
      }),
      compareFields(ctx, field("bill_of_lading", "notifyParty"), field("lc_terms", "notifyParty"), {
        ...parties,
        labels: ["B/L notify party", "LC notify party"],
      }),
    ],
    "The bill's consignee and notify party are the LC's",
  );
