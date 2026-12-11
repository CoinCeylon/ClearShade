import { describe, expect, it } from "vitest";

import {
  FINAL_STATUSES,
  isFinal,
  nextStatus,
  TRANSACTION_EVENTS,
  TRANSACTION_STATUSES,
  TransitionError,
} from "../../src/transactions/state.js";

describe("a transaction's states", () => {
  // Every transition there is. Anything not in this list must throw.
  const ALLOWED: Record<string, string> = {
    "built allWitnessed": "signed",
    "built windowPassed": "expired",
    "built rejected": "failed",
    "signed accepted": "submitted",
    "signed rejected": "failed",
    "signed windowPassed": "expired",
    "submitted deep": "confirmed",
    "submitted windowPassed": "expired",
  };

  it("allows exactly the listed transitions, and throws on every other pair", () => {
    let allowed = 0;
    let refused = 0;
    for (const from of TRANSACTION_STATUSES)
      for (const event of TRANSACTION_EVENTS) {
        const expected = ALLOWED[`${from} ${event}`];
        if (expected === undefined) {
          expect(() => nextStatus(from, event), `${from} ${event}`).toThrow(TransitionError);
          refused += 1;
        } else {
          expect(nextStatus(from, event), `${from} ${event}`).toBe(expected);
          allowed += 1;
        }
      }
    expect(allowed).toBe(Object.keys(ALLOWED).length);
    expect(allowed + refused).toBe(TRANSACTION_STATUSES.length * TRANSACTION_EVENTS.length);
  });

  it("never leaves a final state, and never goes back", () => {
    expect(FINAL_STATUSES).toEqual(["confirmed", "expired", "failed"]);
    for (const status of FINAL_STATUSES) {
      expect(isFinal(status)).toBe(true);
      for (const event of TRANSACTION_EVENTS)
        expect(() => nextStatus(status, event)).toThrow(TransitionError);
    }
    // No transition leads to `built`: a transaction is never reopened, and its window never extended.
    expect(Object.values(ALLOWED)).not.toContain("built");
    expect(isFinal("built")).toBe(false);
  });

  it("says which transition was refused", () => {
    const error = (() => {
      try {
        nextStatus("confirmed", "accepted");
        return undefined;
      } catch (thrown) {
        return thrown as TransitionError;
      }
    })();
    expect(error).toMatchObject({ from: "confirmed", event: "accepted" });
  });
});
