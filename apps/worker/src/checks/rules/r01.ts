import { partyKey } from "../normalise.js";
import { compareFields, conclude, field } from "./support.js";
import type { Rule } from "./types.js";

const parties = { key: partyKey, expected: "a party name" } as const;

/** R01 (UCP 600 art. 18(a)): the invoice is issued by the LC's beneficiary and made out to its applicant. */
export const r01: Rule = (ctx) =>
  conclude(
    "R01",
    [
      compareFields(ctx, field("invoice", "seller"), field("lc_terms", "beneficiary"), {
        ...parties,
        labels: ["Invoice seller", "LC beneficiary"],
      }),
      compareFields(ctx, field("invoice", "buyer"), field("lc_terms", "applicant"), {
        ...parties,
        labels: ["Invoice buyer", "LC applicant"],
      }),
    ],
    "The invoice is issued by the beneficiary and made out to the applicant",
  );
