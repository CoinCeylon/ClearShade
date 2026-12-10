import { portParts, samePort } from "../normalise.js";
import { compareFields, conclude, field } from "./support.js";
import type { Rule } from "./types.js";

const ports = { key: portParts, same: samePort, expected: "a port name" } as const;

/**
 * R07 (UCP 600 art. 20(a)(iii)): the bill's ports of loading and discharge are the LC's, without case or
 * punctuation. "COLOMBO, SRI LANKA" matches "COLOMBO".
 */
export const r07: Rule = (ctx) =>
  conclude(
    "R07",
    [
      compareFields(ctx, field("bill_of_lading", "portOfLoading"), field("lc_terms", "portOfLoading"), {
        ...ports,
        labels: ["B/L port of loading", "LC port of loading"],
      }),
      compareFields(ctx, field("bill_of_lading", "portOfDischarge"), field("lc_terms", "portOfDischarge"), {
        ...ports,
        labels: ["B/L port of discharge", "LC port of discharge"],
      }),
    ],
    "The bill's ports of loading and discharge are the LC's",
  );
