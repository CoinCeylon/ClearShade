import type { DocumentType } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import type { Rule } from "../../../src/checks/rules/index.js";
import { run, unusable } from "../fixtures.js";

/**
 * For each field a rule cannot do without: however the field is unusable, the rule says `needs_review`
 * (never `pass`, never `fail`) and its detail names what is missing.
 */
export function itNeedsEachField(rule: Rule, fields: readonly (readonly [DocumentType, string])[]): void {
  describe.each(fields)("without %s.%s", (type, name) => {
    it.each(unusable(type, name))("%s: needs_review, naming what is missing", (how, extraction) => {
      const result = run(rule, extraction);
      expect(result.result).toBe("needs_review");
      // One unusable field is named itself; a whole unusable document is named by its fields.
      expect(result.detail).toContain(
        how === "not grounded" || how === "not stated" ? `${type}.${name}` : `${type}.`,
      );
    });
  });
}
