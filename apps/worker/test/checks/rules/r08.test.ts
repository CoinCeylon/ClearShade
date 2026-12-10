import { describe, expect, it } from "vitest";

import { DEFECT_TERMS } from "../../../src/checks/normalise.js";
import { r08 } from "../../../src/checks/rules/r08.js";
import {
  absent,
  consistent,
  g,
  refused,
  run,
  ungrounded,
  withField,
  withStatus,
  without,
  type Field,
} from "../fixtures.js";

const withClauses = (...clauses: Field[]) => withField(consistent(), "bill_of_lading", "clauses", clauses);

describe("R08: the bill of lading is clean", () => {
  it('passes "SAID TO CONTAIN 1,200 CARTONS" and "SHIPPER\'S LOAD AND COUNT"', () => {
    expect(run(r08, consistent())).toEqual({
      id: "R08",
      result: "pass",
      detail: "No clause on the bill of lading declares defective goods or packaging",
    });
    expect(run(r08, withClauses(g("SAID TO CONTAIN 1,200 CARTONS"))).result).toBe("pass");
    expect(run(r08, withClauses(g("Shipper's load, stow and count"))).result).toBe("pass");
  });

  it("passes a bill with no clauses", () => {
    expect(run(r08, withClauses()).result).toBe("pass");
  });

  it('fails "2 CARTONS WET", quoting the clause', () => {
    expect(run(r08, withClauses(g("SAID TO CONTAIN 1,200 CARTONS"), g("2 CARTONS WET")))).toEqual({
      id: "R08",
      result: "fail",
      detail: 'Clause 2 "2 CARTONS WET" declares WET',
    });
  });

  it.each(DEFECT_TERMS)("fails a clause with %s", (term) => {
    const result = run(r08, withClauses(g(`3 packages ${term.toLowerCase()} on arrival`)));
    expect(result.result).toBe("fail");
    expect(result.detail).toContain(term);
  });

  it("reads the term across case, punctuation and full-width letters", () => {
    expect(run(r08, withClauses(g("cartons: wet!"))).result).toBe("fail");
    expect(run(r08, withClauses(g("ＷＥＴ cartons"))).result).toBe("fail");
    expect(run(r08, withClauses(g("insufficient   packing"))).result).toBe("fail");
  });

  it("matches whole words only", () => {
    // WETHERBY is a name, not WET; PACKING alone is not INSUFFICIENT PACKING.
    expect(run(r08, withClauses(g("VIA WETHERBY TERMINAL"), g("PACKING LIST ATTACHED"))).result).toBe("pass");
  });

  it("finds a term in the source quote even if the model's value leaves it out", () => {
    const result = run(
      r08,
      withClauses(g("SAID TO CONTAIN", "2 CARTONS WET, SAID TO CONTAIN 1,200 CARTONS")),
    );
    expect(result.result).toBe("fail");
  });

  it("lists every defective clause", () => {
    const result = run(r08, withClauses(g("2 CARTONS WET"), g("CLEAN ON BOARD"), g("1 DRUM LEAKING")));
    expect(result.detail).toBe(
      'Clause 1 "2 CARTONS WET" declares WET; Clause 3 "1 DRUM LEAKING" declares LEAKING',
    );
  });

  describe("a clause that is not grounded", () => {
    it("cannot clear the bill: needs review, naming the clause", () => {
      const result = run(r08, withClauses(g("SAID TO CONTAIN 1,200 CARTONS"), ungrounded("CLEAN ON BOARD")));
      expect(result.result).toBe("needs_review");
      expect(result.detail).toContain("bill_of_lading.clauses[1]");
    });

    it("cannot fail the bill either, whatever it says", () => {
      const result = run(r08, withClauses(ungrounded("ALL CARTONS WET AND DAMAGED")));
      expect(result.result).toBe("needs_review");
    });

    it("does not hide a grounded defect", () => {
      expect(run(r08, withClauses(ungrounded("CLEAN ON BOARD"), g("2 CARTONS WET"))).result).toBe("fail");
    });

    it("an empty entry is not a clean clause", () => {
      expect(run(r08, withClauses(absent)).result).toBe("needs_review");
    });
  });

  it.each([
    ["a scan", withStatus(consistent(), "bill_of_lading", "needs_human_confirmation")],
    ["not read by the model", refused(consistent(), "bill_of_lading")],
    ["not uploaded", without(consistent(), "bill_of_lading")],
  ])("needs review when the bill is %s", (_, extraction) => {
    const result = run(r08, extraction);
    expect(result.result).toBe("needs_review");
    expect(result.detail).toContain("bill of lading's clauses were not read");
  });

  it("does not look for defects outside the clauses", () => {
    const extraction = withField(
      consistent(),
      "bill_of_lading",
      "goodsDescription",
      g("WET WIPES, 1,200 CARTONS"),
    );
    expect(run(r08, extraction).result).toBe("pass");
  });
});
