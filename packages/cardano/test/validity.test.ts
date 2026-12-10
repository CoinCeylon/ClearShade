import { describe, expect, it } from "vitest";

import {
  DEFAULT_VALIDITY_WINDOWS,
  DEFAULT_WINDOW_MS,
  MAX_AHEAD_MS,
  MIN_VALIDITY_MS,
  PLEDGE_WINDOW_MS,
  PREPROD_SLOT_CONFIG,
  slotToPosixMs,
  validityFor,
  ValidityWindowError,
  windowFor,
} from "../src/index.js";
import { TIP } from "./chain-fixture.js";

const preprod = PREPROD_SLOT_CONFIG;
/** When slot TIP begins. */
const NOW = 1_796_904_000_000n;

/* The validators' rules (contracts/cardano/lib/clearshade/utils.ak), for the ends of a range. */
const validBefore = (upperMs: bigint, inclusive: boolean, deadline: bigint) =>
  inclusive ? upperMs < deadline : upperMs <= deadline;
const validFrom = (lowerMs: bigint, t: bigint) => lowerMs >= t;

describe("validityFor", () => {
  it("starts at the tip, inclusive, and ends a window later, exclusive", () => {
    const validity = validityFor("transfer", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS });
    expect(validity).toEqual({ fromSlot: TIP, toSlot: TIP + 1800, fromMs: NOW, toMs: NOW + 1_800_000n });
    expect(validity.fromMs).toBe(slotToPosixMs(validity.fromSlot, preprod));
    expect(validity.toMs).toBe(slotToPosixMs(validity.toSlot, preprod));
  });

  it("gives a Pledge exactly 600 slots", () => {
    const validity = validityFor("pledge", TIP, preprod, { windowMs: PLEDGE_WINDOW_MS });
    expect(validity.toSlot - validity.fromSlot).toBe(600);
    expect(PLEDGE_WINDOW_MS).toBe(600_000);
  });

  it("refuses any other window for a Pledge", () => {
    for (const windowMs of [PLEDGE_WINDOW_MS + 1000, PLEDGE_WINDOW_MS - 1000, DEFAULT_WINDOW_MS])
      expect(() => validityFor("pledge", TIP, preprod, { windowMs })).toThrow(
        /a Pledge is valid for exactly 10 minutes/,
      );
  });

  it("has the windows of DESIGN §5.6 as defaults, and never takes Pledge's from a caller", () => {
    expect(DEFAULT_VALIDITY_WINDOWS).toEqual({
      issue: 1_800_000,
      transfer: 1_800_000,
      pledge: 600_000,
      list: 1_800_000,
      buy: 1_800_000,
      releasePledge: 1_800_000,
      enforce: 1_800_000,
      cancelListing: 1_800_000,
      // Two hours: three parties sign a ConfirmRelease in turn.
      confirmRelease: 7_200_000,
      surrender: 1_800_000,
      refusedTransferDemo: 1_800_000,
      depositMint: 1_800_000,
      depositBurn: 1_800_000,
    });
    expect(Object.isFrozen(DEFAULT_VALIDITY_WINDOWS)).toBe(true);
    expect(windowFor("transfer", undefined)).toBe(1_800_000);
    expect(windowFor("transfer", { transfer: 120_000 })).toBe(120_000);
    expect(windowFor("list", { transfer: 120_000 })).toBe(1_800_000);
    expect(windowFor("pledge", { pledge: 3_600_000 })).toBe(600_000);
  });

  describe("a deadline the range must end before (a listing's expiry)", () => {
    it.each<[string, bigint, number]>([
      ["exactly at a slot start", NOW + 600_000n, TIP + 599],
      ["one millisecond after a slot start", NOW + 600_001n, TIP + 599],
      ["one millisecond before a slot start", NOW + 599_999n, TIP + 598],
    ])("cuts the range to end one whole slot before a deadline %s", (_, deadline, toSlot) => {
      const validity = validityFor("list", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        endsBeforeMs: deadline,
      });
      expect(validity.fromSlot).toBe(TIP);
      expect(validity.toSlot).toBe(toSlot);
      // The validators' valid_before holds whichever way the upper bound is marked.
      expect(validBefore(validity.toMs, true, deadline)).toBe(true);
      expect(validBefore(validity.toMs, false, deadline)).toBe(true);
      expect(deadline - validity.toMs).toBeGreaterThanOrEqual(1000n);
    });

    it("leaves the window alone when the deadline is later", () => {
      const validity = validityFor("buy", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        endsBeforeMs: NOW + 1_801_000n,
      });
      expect(validity.toSlot).toBe(TIP + 1800);
      // One millisecond sooner, and the range gives up its last slot.
      expect(
        validityFor("buy", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, endsBeforeMs: NOW + 1_800_999n })
          .toSlot,
      ).toBe(TIP + 1799);
    });

    it("refuses a deadline that leaves less than a minute", () => {
      // 61 s after the tip: the range would be 60 slots, exactly the minimum.
      expect(
        validityFor("list", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, endsBeforeMs: NOW + 61_000n })
          .toSlot,
      ).toBe(TIP + 60);
      for (const deadline of [NOW + 60_999n, NOW + 60_000n, NOW + 1n, NOW, NOW - 1n, NOW - 86_400_000n])
        expect(() =>
          validityFor("list", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, endsBeforeMs: deadline }),
        ).toThrow(ValidityWindowError);
      expect(() =>
        validityFor("list", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, endsBeforeMs: NOW }),
      ).toThrow(/the deadline is less than a minute after the transaction could start/);
      expect(MIN_VALIDITY_MS).toBe(60_000);
    });

    it("refuses a deadline before the network's slots began, as a ValidityWindowError", () => {
      expect(() =>
        validityFor("list", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, endsBeforeMs: 5n }),
      ).toThrow(ValidityWindowError);
    });
  });

  describe("a time the lower bound must be at or after (Enforce, after enforceable_after)", () => {
    const later = NOW + 3_600_000n;

    it.each<[string, bigint, number]>([
      ["exactly at a slot start", later, TIP + 3600],
      ["one millisecond after a slot start", later + 1n, TIP + 3601],
      ["one millisecond before a slot start", later - 1n, TIP + 3600],
    ])("starts at the first slot that begins at or after a time %s", (_, time, fromSlot) => {
      const validity = validityFor("enforce", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        startsAtOrAfterMs: time,
      });
      expect(validity.fromSlot).toBe(fromSlot);
      expect(validity.toSlot).toBe(fromSlot + 1800);
      // The inclusive lower bound the validator sees is never before the time.
      expect(validFrom(validity.fromMs, time)).toBe(true);
      expect(validFrom(slotToPosixMs(validity.fromSlot - 1, preprod), time)).toBe(false);
    });

    it("keeps the earliest valid lower bound when the time has passed, and counts the window from the tip", () => {
      const validity = validityFor("enforce", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        startsAtOrAfterMs: NOW - 86_400_000n,
      });
      expect(validity.fromSlot).toBe(TIP - 86_400);
      expect(validity.toSlot).toBe(TIP + 1800);
      expect(validFrom(validity.fromMs, NOW - 86_400_000n)).toBe(true);
      // Exactly at the tip's own slot start: that slot.
      expect(
        validityFor("enforce", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, startsAtOrAfterMs: NOW })
          .fromSlot,
      ).toBe(TIP);
    });

    it("refuses a start so far ahead that the range would end past the horizon", () => {
      const farAhead = NOW + BigInt(MAX_AHEAD_MS);
      expect(() =>
        validityFor("enforce", TIP, preprod, { windowMs: DEFAULT_WINDOW_MS, startsAtOrAfterMs: farAhead }),
      ).toThrow(/would end past the horizon/);
      // Just inside: it starts 36 hours less one window ahead, and ends exactly at the horizon.
      const inside = NOW + BigInt(MAX_AHEAD_MS - DEFAULT_WINDOW_MS);
      const validity = validityFor("enforce", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        startsAtOrAfterMs: inside,
      });
      expect(validity.toSlot - TIP).toBe(MAX_AHEAD_MS / 1000);
    });
  });

  describe("a time the lower bound must be strictly after (cancelling by expiry)", () => {
    const expired = NOW - 3_600_000n;

    it.each<[string, bigint, number]>([
      // The slot that begins exactly at the time is not after it.
      ["exactly at a slot start", expired, TIP - 3600 + 1],
      ["one millisecond after a slot start", expired + 1n, TIP - 3600 + 1],
      ["one millisecond before a slot start", expired - 1n, TIP - 3600],
    ])("starts at the first slot that begins after a time %s", (_, time, fromSlot) => {
      const validity = validityFor("cancelListing", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        startsAfterMs: time,
      });
      expect(validity.fromSlot).toBe(fromSlot);
      expect(validity.toSlot).toBe(TIP + 1800);
      // The validators' starts_after holds whichever way the lower bound is marked.
      expect(validity.fromMs).toBeGreaterThan(time);
      expect(slotToPosixMs(validity.fromSlot - 1, preprod)).toBeLessThanOrEqual(time);
    });

    it("starts in the future when the time has not come, a window after that", () => {
      const validity = validityFor("cancelListing", TIP, preprod, {
        windowMs: DEFAULT_WINDOW_MS,
        startsAfterMs: NOW + 600_000n,
      });
      expect(validity.fromSlot).toBe(TIP + 601);
      expect(validity.toSlot).toBe(TIP + 601 + 1800);
    });
  });

  it("never reaches more than 36 hours ahead", () => {
    expect(MAX_AHEAD_MS).toBe(129_600_000);
    expect(validityFor("transfer", TIP, preprod, { windowMs: MAX_AHEAD_MS }).toSlot).toBe(TIP + 129_600);
    expect(() => validityFor("transfer", TIP, preprod, { windowMs: MAX_AHEAD_MS + 1000 })).toThrow(
      /reaches past the 36-hour horizon/,
    );
  });

  it.each<[string, number, RegExp]>([
    ["a window of 0", 0, /the range is shorter than a minute/],
    ["a negative window", -60_000, /the range is shorter than a minute/],
    ["a window under a minute", 59_000, /the range is shorter than a minute/],
    ["a window that is not a whole number of slots", 60_500, /must be a whole number of slots/],
    ["a window of a slot and a half", 1_800_500, /must be a whole number of slots/],
    ["a window that is not a number", Number.NaN, /must be a whole number of slots/],
    ["an endless window", Number.POSITIVE_INFINITY, /must be a whole number of slots/],
  ])("refuses %s", (_, windowMs, message) => {
    expect(() => validityFor("transfer", TIP, preprod, { windowMs })).toThrow(ValidityWindowError);
    expect(() => validityFor("transfer", TIP, preprod, { windowMs })).toThrow(message);
  });

  it("accepts a window of exactly a minute", () => {
    expect(validityFor("transfer", TIP, preprod, { windowMs: 60_000 }).toSlot).toBe(TIP + 60);
  });

  it.each<[string, number]>([
    ["a tip before the network's one-second slots", 86_399],
    ["a negative tip", -1],
    ["a fractional tip", TIP + 0.5],
    ["a tip that is not a number", Number.NaN],
  ])("refuses %s", (_, tip) => {
    expect(() => validityFor("transfer", tip, preprod, { windowMs: DEFAULT_WINDOW_MS })).toThrow(
      /is not a slot of this network/,
    );
  });

  it("names the purpose in its refusal", () => {
    try {
      validityFor("buy", TIP, preprod, { windowMs: 0 });
      throw new Error("no refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidityWindowError);
      expect((error as ValidityWindowError).purpose).toBe("buy");
      expect((error as Error).message).toMatch(/^buy: /);
    }
  });

  it("works with slots that are not one second long", () => {
    const devnet = { zeroTime: 1_796_860_800_000, zeroSlot: 0, slotLength: 200 };
    const validity = validityFor("pledge", 1000, devnet, { windowMs: PLEDGE_WINDOW_MS });
    expect(validity).toEqual({
      fromSlot: 1000,
      toSlot: 4000,
      fromMs: 1_796_860_800_000n + 200_000n,
      toMs: 1_796_860_800_000n + 800_000n,
    });
  });
});
