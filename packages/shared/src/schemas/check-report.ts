import { z } from "zod";

import { Hex32, TitleId } from "./primitives.js";

export const DocumentType = z.enum(["invoice", "packing_list", "bill_of_lading", "lc_terms"]);
export type DocumentType = z.infer<typeof DocumentType>;
export const RuleResult = z.enum(["pass", "fail", "needs_review"]);
export type RuleResult = z.infer<typeof RuleResult>;

const GroundedField = z.strictObject({
  value: z.string().nullable(),
  quote: z.string().nullable(),
  page: z.number().int().min(1).nullable(),
  grounded: z.boolean(),
});

/**
 * Sanctions screening. A report never says `clear` without naming the lists it was screened against:
 * `not_screened` goes with `listsVersion: null`, and the other two results with the lists' version.
 */
const Sanctions = z
  .strictObject({
    result: z.enum(["clear", "potential_match", "not_screened"]),
    listsVersion: z.string().min(1).nullable(),
  })
  .refine((s) => (s.result === "not_screened") === (s.listsVersion === null), {
    message: "listsVersion is null exactly when the result is not_screened",
  });

/** The signed AI check report (DESIGN §10.4). */
export const CheckReport = z.strictObject({
  schema: z.literal("clearshade.check/v1"),
  titleId: TitleId,
  documents: z.array(
    z.strictObject({
      type: DocumentType,
      sha256: Hex32,
      fields: z.record(z.string(), GroundedField),
    }),
  ),
  rules: z.array(
    z.strictObject({
      id: z.string().regex(/^R\d{2}$/),
      result: RuleResult,
      detail: z.string(),
    }),
  ),
  sanctions: Sanctions,
  outcome: RuleResult,
  model: z.string().min(1),
  rulesetVersion: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type CheckReport = z.infer<typeof CheckReport>;
