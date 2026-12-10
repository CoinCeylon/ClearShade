import { SLOT_CONFIG_NETWORK, slotToBeginUnixTime, unixTimeToEnclosingSlot } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  enforceableAfterFor,
  firstSlotAfter,
  firstSlotAtOrAfter,
  latestBlockTip,
  koiosTip,
  lowerSlotAfter,
  lowerSlotAtOrAfter,
  posixMsToSlot,
  PREPROD_SLOT_CONFIG,
  slotConfigFromGenesis,
  SlotTimeError,
  slotToPosixMs,
  tipSlot,
  upperSlotBefore,
  whenEnforceable,
  type SlotConfig,
} from "../src/codecs/index.js";

const preprod = PREPROD_SLOT_CONFIG;

/** Thu 17 Dec 2026 00:00:00 UTC, the fixtures' `enforceable_after`: the exact start of a slot. */
const T = 1_797_465_600_000n;
/** The slot that begins at T. */
const K = 86_400 + (1_797_465_600 - 1_655_769_600);

/*
 * What the validators check (contracts/cardano/lib/clearshade/utils.ak), written again here so
 * each helper is tested against the rule it exists for, with the bound marked either way.
 */
const validBefore = (upperMs: bigint, inclusive: boolean, deadline: bigint) =>
  inclusive ? upperMs < deadline : upperMs <= deadline;
const validFrom = (lowerMs: bigint, t: bigint) => lowerMs >= t;
const startsAfter = (lowerMs: bigint, inclusive: boolean, t: bigint) =>
  inclusive ? lowerMs > t : lowerMs >= t;

describe("the Preprod slot configuration", () => {
  it("is the one Mesh has", () => {
    expect(SLOT_CONFIG_NETWORK.preprod).toMatchObject(preprod);
    expect(preprod).toEqual({ zeroTime: 1_655_769_600_000, zeroSlot: 86_400, slotLength: 1000 });
  });

  it("converts as Mesh converts", () => {
    for (const slot of [86_400, 86_401, K - 1, K, K + 1]) {
      const ms = slotToPosixMs(slot, preprod);
      expect(Number(ms)).toBe(slotToBeginUnixTime(slot, SLOT_CONFIG_NETWORK.preprod));
      expect(posixMsToSlot(ms, preprod)).toBe(
        unixTimeToEnclosingSlot(Number(ms), SLOT_CONFIG_NETWORK.preprod),
      );
      expect(posixMsToSlot(ms + 999n, preprod)).toBe(slot);
    }
  });

  it("cannot be changed by a caller", () => {
    expect(Object.isFrozen(preprod)).toBe(true);
  });
});

describe("slotToPosixMs and posixMsToSlot", () => {
  it("gives the start of a slot", () => {
    expect(slotToPosixMs(86_400, preprod)).toBe(1_655_769_600_000n);
    expect(slotToPosixMs(K, preprod)).toBe(T);
    expect(slotToPosixMs(K + 1, preprod)).toBe(T + 1000n);
  });

  it("gives the slot that holds a moment, at its start and one millisecond either side", () => {
    expect(posixMsToSlot(T - 1n, preprod)).toBe(K - 1);
    expect(posixMsToSlot(T, preprod)).toBe(K);
    expect(posixMsToSlot(T + 1n, preprod)).toBe(K);
    expect(posixMsToSlot(T + 999n, preprod)).toBe(K);
    expect(posixMsToSlot(T + 1000n, preprod)).toBe(K + 1);
  });

  it("refuses a slot or a time before one-second slots began", () => {
    expect(() => slotToPosixMs(86_399, preprod)).toThrow(SlotTimeError);
    expect(() => slotToPosixMs(-1, preprod)).toThrow(SlotTimeError);
    expect(() => slotToPosixMs(1.5, preprod)).toThrow(SlotTimeError);
    expect(() => posixMsToSlot(1_655_769_599_999n, preprod)).toThrow(
      /before the network's fixed-length slots began/,
    );
    expect(posixMsToSlot(1_655_769_600_000n, preprod)).toBe(86_400);
  });

  it("refuses a time so far ahead that its slot is past what a number holds", () => {
    expect(() => posixMsToSlot(10n ** 30n, preprod)).toThrow(/out of range/);
    expect(() => upperSlotBefore(10n ** 30n, preprod)).toThrow(SlotTimeError);
    expect(() => lowerSlotAtOrAfter(10n ** 30n, preprod)).toThrow(SlotTimeError);
    expect(() => lowerSlotAfter(10n ** 30n, preprod)).toThrow(SlotTimeError);
  });

  it("refuses a time given as a number", () => {
    expect(() => posixMsToSlot(Number(T) as unknown as bigint, preprod)).toThrow(/must be a bigint/);
    expect(() => upperSlotBefore(Number(T) as unknown as bigint, preprod)).toThrow(SlotTimeError);
  });
});

describe("upperSlotBefore: the upper bound for a transaction valid strictly before a deadline", () => {
  it.each<[string, bigint, number]>([
    ["exactly at a slot start", T, K - 1],
    ["one millisecond after a slot start", T + 1n, K - 1],
    ["one millisecond before a slot start", T - 1n, K - 2],
    ["at the last millisecond of the slot", T + 999n, K - 1],
    ["at the next slot start", T + 1000n, K],
  ])("a deadline %s", (_, deadline, slot) => {
    expect(upperSlotBefore(deadline, preprod)).toBe(slot);
  });

  it.each([T - 1001n, T - 1000n, T - 999n, T - 1n, T, T + 1n, T + 999n, T + 1000n, T + 1001n])(
    "for deadline %s, satisfies valid_before whichever way the bound is marked, and is the latest slot that does",
    (deadline) => {
      const slot = upperSlotBefore(deadline, preprod);
      const bound = slotToPosixMs(slot, preprod);
      expect(validBefore(bound, true, deadline)).toBe(true);
      expect(validBefore(bound, false, deadline)).toBe(true);
      // At least one whole slot before the deadline, and the next slot is not.
      expect(deadline - bound).toBeGreaterThanOrEqual(1000n);
      expect(deadline - slotToPosixMs(slot + 1, preprod)).toBeLessThan(1000n);
    },
  );

  it("refuses a deadline with no slot before it", () => {
    expect(() => upperSlotBefore(1_655_769_600_000n, preprod)).toThrow(/leaves no slot before it/);
    expect(() => upperSlotBefore(1_655_769_600_999n, preprod)).toThrow(SlotTimeError);
    expect(upperSlotBefore(1_655_769_601_000n, preprod)).toBe(86_400);
    expect(() => upperSlotBefore(1_655_769_599_000n, preprod)).toThrow(SlotTimeError);
  });
});

describe("lowerSlotAtOrAfter: the lower bound for Enforce", () => {
  it.each<[string, bigint, number]>([
    ["exactly at a slot start", T, K],
    ["one millisecond after a slot start", T + 1n, K + 1],
    ["one millisecond before a slot start", T - 1n, K],
    ["at the last millisecond of the slot", T + 999n, K + 1],
    ["at the next slot start", T + 1000n, K + 1],
  ])("a time %s", (_, time, slot) => {
    expect(lowerSlotAtOrAfter(time, preprod)).toBe(slot);
  });

  it.each([T - 1n, T, T + 1n, T + 999n, T + 1000n])(
    "for time %s, satisfies valid_from, and is the earliest slot that does",
    (time) => {
      const slot = lowerSlotAtOrAfter(time, preprod);
      expect(validFrom(slotToPosixMs(slot, preprod), time)).toBe(true);
      expect(validFrom(slotToPosixMs(slot - 1, preprod), time)).toBe(false);
    },
  );
});

describe("lowerSlotAfter: the lower bound for CancelListing after expiry", () => {
  it.each<[string, bigint, number]>([
    ["exactly at a slot start", T, K + 1],
    ["one millisecond after a slot start", T + 1n, K + 1],
    ["one millisecond before a slot start", T - 1n, K],
    ["at the last millisecond of the slot", T + 999n, K + 1],
    ["at the next slot start", T + 1000n, K + 2],
  ])("a time %s", (_, time, slot) => {
    expect(lowerSlotAfter(time, preprod)).toBe(slot);
  });

  it.each([T - 1n, T, T + 1n, T + 999n, T + 1000n])(
    "for time %s, satisfies starts_after whichever way the bound is marked, and is the earliest slot that does",
    (time) => {
      const slot = lowerSlotAfter(time, preprod);
      const bound = slotToPosixMs(slot, preprod);
      expect(startsAfter(bound, true, time)).toBe(true);
      expect(startsAfter(bound, false, time)).toBe(true);
      expect(startsAfter(slotToPosixMs(slot - 1, preprod), true, time)).toBe(false);
    },
  );
});

describe("firstSlotAtOrAfter and firstSlotAfter: the earliest valid lower bounds", () => {
  it.each<[string, bigint, number, number]>([
    ["exactly at a slot start", T, K, K + 1],
    ["one millisecond after a slot start", T + 1n, K + 1, K + 1],
    ["one millisecond before a slot start", T - 1n, K, K],
    ["at the last millisecond of the slot", T + 999n, K + 1, K + 1],
  ])("a time %s", (_, time, atOrAfter, after) => {
    expect(firstSlotAtOrAfter(time, preprod)).toBe(atOrAfter);
    expect(firstSlotAfter(time, preprod)).toBe(after);
    // The earliest slots the validators' rules accept, whichever way the bound is marked.
    expect(validFrom(slotToPosixMs(atOrAfter, preprod), time)).toBe(true);
    expect(validFrom(slotToPosixMs(atOrAfter - 1, preprod), time)).toBe(false);
    expect(startsAfter(slotToPosixMs(after, preprod), true, time)).toBe(true);
    expect(startsAfter(slotToPosixMs(after, preprod), false, time)).toBe(true);
    expect(startsAfter(slotToPosixMs(after - 1, preprod), true, time)).toBe(false);
  });

  it("give the network's first slot for a time before its slots began", () => {
    const start = 1_655_769_600_000n;
    for (const time of [0n, -1n, start - 1n]) {
      expect(firstSlotAtOrAfter(time, preprod)).toBe(86_400);
      expect(firstSlotAfter(time, preprod)).toBe(86_400);
    }
    // At the very start: the first slot begins at it, so "at or after" is that slot, "after" the next.
    expect(firstSlotAtOrAfter(start, preprod)).toBe(86_400);
    expect(firstSlotAfter(start, preprod)).toBe(86_401);
    expect(firstSlotAtOrAfter(start + 1n, preprod)).toBe(86_401);
  });

  it("refuse a time no slot reaches", () => {
    expect(() => firstSlotAtOrAfter(10n ** 30n, preprod)).toThrow(SlotTimeError);
    expect(() => firstSlotAfter(10n ** 30n, preprod)).toThrow(SlotTimeError);
  });
});

describe("when a pledge can be enforced", () => {
  const HOUR = 3_600_000n;
  const DAY = 24n * HOUR;
  const WEEK = 7n * DAY;
  /** Thu 10 Dec 2026 00:00:00 UTC: a week boundary, counted from the Unix epoch. */
  const THURSDAY = 1_796_860_800_000n;

  it("rounds up to a whole week from the Unix epoch, which ends on a Thursday at 00:00 UTC", () => {
    expect(THURSDAY % WEEK).toBe(0n);
    expect(new Date(Number(THURSDAY)).toISOString()).toBe("2026-12-10T00:00:00.000Z");
    expect(new Date(Number(THURSDAY)).getUTCDay()).toBe(4);
    // A zero-tenor pledge made after that Thursday's first instant waits for the next Thursday.
    for (const pledgedAtMs of [THURSDAY + 1n, THURSDAY + 12n * HOUR, THURSDAY + WEEK - 1n])
      expect(enforceableAfterFor({ pledgedAtMs, tenorMs: 0n, rounding: "week" })).toBe(THURSDAY + WEEK);
    expect(new Date(Number(THURSDAY + WEEK)).toISOString()).toBe("2026-12-17T00:00:00.000Z");
  });

  it("leaves a time that is already on a boundary where it is", () => {
    expect(enforceableAfterFor({ pledgedAtMs: THURSDAY, tenorMs: 0n, rounding: "week" })).toBe(THURSDAY);
    expect(enforceableAfterFor({ pledgedAtMs: THURSDAY - 1n, tenorMs: 0n, rounding: "week" })).toBe(THURSDAY);
    expect(enforceableAfterFor({ pledgedAtMs: THURSDAY, tenorMs: WEEK, rounding: "week" })).toBe(
      THURSDAY + WEEK,
    );
  });

  it("adds the tenor before rounding", () => {
    const pledgedAtMs = THURSDAY + 12n * HOUR;
    // 30 days later is a Saturday; the Thursday after it is five weeks after the first.
    expect(enforceableAfterFor({ pledgedAtMs, tenorMs: 30n * DAY, rounding: "week" })).toBe(
      THURSDAY + 5n * WEEK,
    );
    expect(enforceableAfterFor({ pledgedAtMs: 0n, tenorMs: 0n, rounding: "week" })).toBe(0n);
    expect(enforceableAfterFor({ pledgedAtMs: 1n, tenorMs: 0n, rounding: "week" })).toBe(WEEK);
  });

  it("rounds up to a whole hour in demo mode only", () => {
    const pledgedAtMs = THURSDAY + 12n * HOUR + 17n * 60_000n;
    expect(enforceableAfterFor({ pledgedAtMs, tenorMs: 0n, rounding: "hour", demoMode: true })).toBe(
      THURSDAY + 13n * HOUR,
    );
    expect(
      enforceableAfterFor({
        pledgedAtMs: THURSDAY + 13n * HOUR,
        tenorMs: 0n,
        rounding: "hour",
        demoMode: true,
      }),
    ).toBe(THURSDAY + 13n * HOUR);
    expect(
      enforceableAfterFor({
        pledgedAtMs: THURSDAY + 13n * HOUR + 1n,
        tenorMs: 0n,
        rounding: "hour",
        demoMode: true,
      }),
    ).toBe(THURSDAY + 14n * HOUR);
    for (const demoMode of [undefined, false, "true" as unknown as boolean])
      expect(() =>
        enforceableAfterFor({
          pledgedAtMs,
          tenorMs: 0n,
          rounding: "hour",
          ...(demoMode === undefined ? {} : { demoMode }),
        }),
      ).toThrow(/allowed only with DEMO_MODE=true/);
    // Week rounding needs no demo mode, and is the same with it.
    expect(enforceableAfterFor({ pledgedAtMs, tenorMs: 0n, rounding: "week", demoMode: true })).toBe(
      THURSDAY + WEEK,
    );
  });

  it.each<[string, { pledgedAtMs: bigint; tenorMs: bigint; rounding: "week" | "hour" }]>([
    ["a negative time", { pledgedAtMs: -1n, tenorMs: 0n, rounding: "week" }],
    ["a negative tenor", { pledgedAtMs: THURSDAY, tenorMs: -1n, rounding: "week" }],
    [
      "a time given as a number",
      { pledgedAtMs: Number(THURSDAY) as unknown as bigint, tenorMs: 0n, rounding: "week" },
    ],
    [
      "a tenor given as a number",
      { pledgedAtMs: THURSDAY, tenorMs: 0 as unknown as bigint, rounding: "week" },
    ],
    ["a rounding it does not know", { pledgedAtMs: THURSDAY, tenorMs: 0n, rounding: "minute" as "hour" }],
  ])("refuses %s", (_, pledge) => {
    expect(() => enforceableAfterFor(pledge)).toThrow(SlotTimeError);
  });

  it("says when a pledge made now could first be enforced: the date, the slot and when that slot begins", () => {
    // Made at T - 1 ms with no tenor and hour rounding: due at T, the start of slot K.
    const due = whenEnforceable(
      { pledgedAtMs: T - 1n, tenorMs: 0n, rounding: "hour", demoMode: true },
      preprod,
    );
    expect(due).toEqual({ enforceableAfter: T, firstSlot: K, firstSlotMs: T });
    // Made exactly at T: already on the boundary.
    expect(
      whenEnforceable({ pledgedAtMs: T, tenorMs: 0n, rounding: "hour", demoMode: true }, preprod),
    ).toEqual(due);
    // Made at T + 1 ms: the next hour, 3600 slots later.
    expect(
      whenEnforceable({ pledgedAtMs: T + 1n, tenorMs: 0n, rounding: "hour", demoMode: true }, preprod),
    ).toEqual({
      enforceableAfter: T + HOUR,
      firstSlot: K + 3600,
      firstSlotMs: T + HOUR,
    });
    // With week rounding the same pledge waits a week.
    expect(whenEnforceable({ pledgedAtMs: T + 1n, tenorMs: 0n, rounding: "week" }, preprod)).toEqual({
      enforceableAfter: T + WEEK,
      firstSlot: K + 604_800,
      firstSlotMs: T + WEEK,
    });
  });

  it("gives a slot that begins after the due time when the network's slots do not start on it", () => {
    // A devnet whose slots begin 400 ms after a whole second.
    const devnet: SlotConfig = { zeroTime: 1_796_860_800_400, zeroSlot: 0, slotLength: 1000 };
    const made = whenEnforceable(
      { pledgedAtMs: THURSDAY + 1n, tenorMs: 0n, rounding: "hour", demoMode: true },
      devnet,
    );
    expect(made.enforceableAfter).toBe(THURSDAY + HOUR);
    expect(made.firstSlot).toBe(3600);
    expect(made.firstSlotMs).toBe(THURSDAY + HOUR + 400n);
    expect(made.firstSlotMs).toBeGreaterThanOrEqual(made.enforceableAfter);
  });
});

describe("a devnet's slot configuration comes from its genesis", () => {
  it("counts slots from 0 at the system start", () => {
    const config = slotConfigFromGenesis({ systemStart: "2026-12-10T00:00:00Z", slotLength: 1 });
    expect(config).toEqual({ zeroTime: 1_796_860_800_000, zeroSlot: 0, slotLength: 1000 });
    expect(slotToPosixMs(0, config)).toBe(1_796_860_800_000n);
    expect(posixMsToSlot(1_796_860_800_000n + 5_500n, config)).toBe(5);
  });

  it("takes the start in seconds, as a genesis endpoint gives it", () => {
    expect(slotConfigFromGenesis({ systemStart: 1_796_860_800, slotLength: 1 }).zeroTime).toBe(
      1_796_860_800_000,
    );
  });

  it("works with slots that are not one second long", () => {
    const config: SlotConfig = slotConfigFromGenesis({ systemStart: 1_796_860_800, slotLength: 0.2 });
    expect(config.slotLength).toBe(200);
    const start = 1_796_860_800_000n;
    expect(upperSlotBefore(start + 1000n, config)).toBe(4);
    expect(upperSlotBefore(start + 1001n, config)).toBe(4);
    expect(upperSlotBefore(start + 999n, config)).toBe(3);
    expect(lowerSlotAtOrAfter(start + 1n, config)).toBe(1);
    expect(lowerSlotAfter(start + 200n, config)).toBe(2);
  });

  it("refuses a genesis that makes no sense", () => {
    expect(() => slotConfigFromGenesis({ systemStart: "not a date", slotLength: 1 })).toThrow(SlotTimeError);
    expect(() => slotConfigFromGenesis({ systemStart: 1_796_860_800, slotLength: 0 })).toThrow(SlotTimeError);
    expect(() => slotConfigFromGenesis({ systemStart: -5, slotLength: 1 })).toThrow(SlotTimeError);
    expect(() => posixMsToSlot(T, { zeroTime: 0, zeroSlot: 0, slotLength: 0 })).toThrow(SlotTimeError);
    expect(() => slotToPosixMs(5, { zeroTime: 0.5, zeroSlot: 0, slotLength: 1000 })).toThrow(SlotTimeError);
  });
});

describe("tipSlot reads the chain tip from the provider", () => {
  it("gives the slot a provider reports, as text, a number or a bigint", async () => {
    await expect(tipSlot({ fetchLatestBlock: () => Promise.resolve({ slot: "141782400" }) })).resolves.toBe(
      141_782_400,
    );
    await expect(tipSlot({ fetchLatestBlock: () => Promise.resolve({ slot: 141_782_400 }) })).resolves.toBe(
      141_782_400,
    );
    await expect(tipSlot({ fetchLatestBlock: () => Promise.resolve({ slot: 141_782_400n }) })).resolves.toBe(
      141_782_400,
    );
  });

  it("does not read the local clock", async () => {
    const realNow = Date.now;
    Date.now = () => {
      throw new Error("the local clock was read");
    };
    try {
      await expect(tipSlot({ fetchLatestBlock: () => Promise.resolve({ slot: "7" }) })).resolves.toBe(7);
    } finally {
      Date.now = realNow;
    }
  });

  it.each<[string, unknown]>([
    ["no slot", undefined],
    ["a negative slot", -1],
    ["a fractional slot", 1.5],
    ["text that is not a number", "soon"],
    ["an empty text", ""],
    ["a slot past what a number holds", 2n ** 60n],
    ["null", null],
  ])("refuses %s", async (_, slot) => {
    await expect(
      tipSlot({ fetchLatestBlock: () => Promise.resolve({ slot: slot as string }) }),
    ).rejects.toThrow(SlotTimeError);
  });

  it("passes on a provider's failure", async () => {
    await expect(tipSlot({ fetchLatestBlock: () => Promise.reject(new Error("offline")) })).rejects.toThrow(
      "offline",
    );
  });

  it("reads Koios's tip", async () => {
    const asked: string[] = [];
    const koios = {
      get: (url: string) => {
        asked.push(url);
        return Promise.resolve([
          { hash: "ab".repeat(32), epoch_no: 250, abs_slot: 141_782_400, block_time: 1_797_465_600 },
        ]);
      },
    };
    await expect(tipSlot(koiosTip(koios))).resolves.toBe(141_782_400);
    expect(asked).toEqual(["tip"]);
    await expect(tipSlot(koiosTip({ get: () => Promise.resolve([]) }))).rejects.toThrow(SlotTimeError);
    await expect(tipSlot(koiosTip({ get: () => Promise.resolve({ abs_slot: 5 }) }))).rejects.toThrow(
      SlotTimeError,
    );
    await expect(tipSlot(koiosTip({ get: () => Promise.resolve(null) }))).rejects.toThrow(SlotTimeError);
  });

  it("reads the latest block as Yaci Store gives it", async () => {
    const asked: string[] = [];
    const yaci = {
      get: (url: string) => {
        asked.push(url);
        return Promise.resolve({ slot: 4321, height: 100 });
      },
    };
    await expect(tipSlot(latestBlockTip(yaci))).resolves.toBe(4321);
    expect(asked).toEqual(["blocks/latest"]);
    await expect(tipSlot(latestBlockTip({ get: () => Promise.resolve("nothing") }))).rejects.toThrow(
      SlotTimeError,
    );
  });
});
