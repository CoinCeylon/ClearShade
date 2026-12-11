/*
 * Slots and time: the one conversion every builder, the indexer and the signing policy share.
 *
 * A transaction's validity range is given in slots; a validator sees it in POSIX milliseconds and
 * compares it with the times in the datum. `invalidBefore(s)` gives the range a lower bound at
 * the start of slot `s`, and `invalidHereafter(s)` an upper bound at the start of slot `s`. The
 * helpers below pick the slot for each of the validators' three time rules
 * (contracts/cardano/lib/clearshade/utils.ak) so that the rule holds whichever way the ledger
 * marks the bound, inclusive or exclusive:
 *
 *   valid_before(range, deadline)   List, Buy, ConfirmRelease   upperSlotBefore(deadline)
 *   valid_from(range, t)            Enforce                     lowerSlotAtOrAfter(t)
 *   starts_after(range, t)          CancelListing after expiry  lowerSlotAfter(t)
 *
 * Times are `bigint` milliseconds, as in the datum. Slots are `number`, as Mesh takes them.
 * The current slot is read from the chain tip (`tipSlot`), never from the local clock: a machine
 * whose clock is wrong would build transactions the node refuses or, worse, ranges that mean
 * something else. No Node API is used: this runs in a browser.
 */

/** When slots of a fixed length began, as Mesh's `SlotConfig` names it. */
export type SlotConfig = {
  /** When slot `zeroSlot` began: POSIX milliseconds. */
  zeroTime: number;
  /** The first slot of the fixed length. */
  zeroSlot: number;
  /** Milliseconds in a slot. */
  slotLength: number;
};

/**
 * Cardano Preprod: one-second slots since slot 86,400, which began on 21 June 2022 at 00:00 UTC.
 * The same figures as Mesh's `SLOT_CONFIG_NETWORK.preprod`; a test holds the two equal.
 */
export const PREPROD_SLOT_CONFIG: SlotConfig = Object.freeze({
  zeroTime: 1_655_769_600_000,
  zeroSlot: 86_400,
  slotLength: 1000,
});

export class SlotTimeError extends Error {
  override name = "SlotTimeError";
}

/**
 * The slot configuration of a network made from its Shelley genesis, which is how a local devnet
 * (Yaci DevKit) is described: slots count from 0 at `systemStart`, each `slotLength` seconds long.
 * A devnet's start is the moment it was created, so there is no constant for it.
 */
export function slotConfigFromGenesis(genesis: {
  systemStart: string | number;
  slotLength: number;
}): SlotConfig {
  // A genesis file gives an ISO date; a genesis endpoint gives seconds since 1970.
  const zeroTime =
    typeof genesis.systemStart === "number" ? genesis.systemStart * 1000 : Date.parse(genesis.systemStart);
  const slotLength = genesis.slotLength * 1000;
  return checked({ zeroTime, zeroSlot: 0, slotLength });
}

function checked(config: SlotConfig): SlotConfig {
  const whole = (value: number) => Number.isSafeInteger(value) && value >= 0;
  if (
    !whole(config.zeroTime) ||
    !whole(config.zeroSlot) ||
    !whole(config.slotLength) ||
    config.slotLength === 0
  )
    throw new SlotTimeError(
      "a slot configuration needs a start time, a first slot and a slot length above 0",
    );
  return config;
}

/** Whole slots from `zeroTime` to `ms`, rounded down, and whether `ms` is exactly a slot start. */
function slotsSince(ms: bigint, config: SlotConfig): { whole: bigint; exact: boolean } {
  const { zeroTime, slotLength } = checked(config);
  if (typeof ms !== "bigint") throw new SlotTimeError("a time must be a bigint of POSIX milliseconds");
  const elapsed = ms - BigInt(zeroTime);
  if (elapsed < 0n)
    throw new SlotTimeError(`time ${ms} is before the network's fixed-length slots began (${zeroTime})`);
  return { whole: elapsed / BigInt(slotLength), exact: elapsed % BigInt(slotLength) === 0n };
}

function toSlot(slot: bigint): number {
  if (slot > BigInt(Number.MAX_SAFE_INTEGER)) throw new SlotTimeError(`slot ${slot} is out of range`);
  return Number(slot);
}

/** When a slot begins: POSIX milliseconds. */
export function slotToPosixMs(slot: number, config: SlotConfig): bigint {
  const { zeroTime, zeroSlot, slotLength } = checked(config);
  if (!Number.isSafeInteger(slot) || slot < zeroSlot)
    throw new SlotTimeError(`slot ${slot} is before the network's fixed-length slots began (${zeroSlot})`);
  return BigInt(zeroTime) + BigInt(slot - zeroSlot) * BigInt(slotLength);
}

/** The slot that holds a moment: the last slot that began at or before it. */
export function posixMsToSlot(ms: bigint, config: SlotConfig): number {
  return toSlot(BigInt(config.zeroSlot) + slotsSince(ms, config).whole);
}

/**
 * The slot to give `invalidHereafter` for a transaction that must be valid strictly before
 * `deadlineMs` (a listing's `expires_at`): the latest slot that begins at least one whole slot
 * before the deadline. One slot of margin makes the validator's `valid_before` hold whether the
 * upper bound reaches it marked exclusive (bound <= deadline) or inclusive (bound < deadline).
 */
export function upperSlotBefore(deadlineMs: bigint, config: SlotConfig): number {
  const { whole } = slotsSince(deadlineMs, config);
  // The slot holding the deadline, or beginning exactly at it, is `whole`; one before it begins
  // at least one whole slot earlier.
  if (whole < 1n) throw new SlotTimeError(`deadline ${deadlineMs} leaves no slot before it on this network`);
  return toSlot(BigInt(config.zeroSlot) + whole - 1n);
}

/**
 * The slot to give `invalidBefore` for a transaction that must start at or after `ms` (Enforce,
 * at or after `enforceable_after`): the first slot that begins at or after it.
 */
export function lowerSlotAtOrAfter(ms: bigint, config: SlotConfig): number {
  const { whole, exact } = slotsSince(ms, config);
  return toSlot(BigInt(config.zeroSlot) + whole + (exact ? 0n : 1n));
}

/**
 * The slot to give `invalidBefore` for a transaction that must start strictly after `ms`
 * (CancelListing by anyone, after `expires_at`): the first slot that begins after it.
 */
export function lowerSlotAfter(ms: bigint, config: SlotConfig): number {
  return toSlot(BigInt(config.zeroSlot) + slotsSince(ms, config).whole + 1n);
}

/**
 * The first slot whose start is at or after `ms`: the earliest valid `invalidBefore` for an
 * Enforce, whose validator wants the lower bound at or after `enforceable_after`. A time before
 * the network's fixed-length slots began gives the network's first such slot.
 */
export function firstSlotAtOrAfter(ms: bigint, config: SlotConfig): number {
  return ms <= BigInt(checked(config).zeroTime) ? config.zeroSlot : lowerSlotAtOrAfter(ms, config);
}

/**
 * The first slot whose start is strictly after `ms`: the earliest valid `invalidBefore` for a
 * cancellation by anyone, whose validator wants the lower bound after `expires_at`. A time before
 * the network's fixed-length slots began gives the network's first such slot.
 */
export function firstSlotAfter(ms: bigint, config: SlotConfig): number {
  return ms < BigInt(checked(config).zeroTime) ? config.zeroSlot : lowerSlotAfter(ms, config);
}

// --- When a pledge can be enforced ------------------------------------------------------------

const HOUR_MS = 3_600_000n;
const WEEK_MS = 7n * 24n * HOUR_MS;

/**
 * How a pledge's `enforceable_after` is rounded up (DESIGN §5.5): to a whole week, so that the
 * chain shows only a rough tenor, or to a whole hour in demo mode, so that Enforce can be shown
 * live. Weeks count from the Unix epoch, so a week ends on a Thursday at 00:00 UTC.
 */
export type EnforceRounding = "week" | "hour";

/**
 * The `enforceable_after` of a pledge made at `pledgedAtMs` for a loan of `tenorMs`: the end of
 * the loan, rounded up to the next whole week (or hour). A time already on a boundary stays.
 * Hour rounding is a demo setting and is refused unless `demoMode` is exactly true.
 */
export function enforceableAfterFor(pledge: {
  pledgedAtMs: bigint;
  tenorMs: bigint;
  rounding: EnforceRounding;
  demoMode?: boolean;
}): bigint {
  const { pledgedAtMs, tenorMs, rounding } = pledge;
  if (typeof pledgedAtMs !== "bigint" || typeof tenorMs !== "bigint")
    throw new SlotTimeError("a time and a tenor must be bigints of milliseconds");
  if (pledgedAtMs < 0n || tenorMs < 0n) throw new SlotTimeError("a time and a tenor cannot be negative");
  if (rounding !== "week" && rounding !== "hour")
    throw new SlotTimeError("enforceable_after is rounded up to a week, or to an hour in demo mode");
  if (rounding === "hour" && pledge.demoMode !== true)
    throw new SlotTimeError("rounding enforceable_after to the hour is allowed only with DEMO_MODE=true");
  const step = rounding === "week" ? WEEK_MS : HOUR_MS;
  const due = pledgedAtMs + tenorMs;
  return ((due + step - 1n) / step) * step;
}

/**
 * When a pledge made at `pledgedAtMs` could first be enforced: its `enforceable_after`, and the
 * first slot (with the time it begins) that an Enforce may be valid from.
 */
export function whenEnforceable(
  pledge: { pledgedAtMs: bigint; tenorMs: bigint; rounding: EnforceRounding; demoMode?: boolean },
  config: SlotConfig,
): { enforceableAfter: bigint; firstSlot: number; firstSlotMs: bigint } {
  const enforceableAfter = enforceableAfterFor(pledge);
  const firstSlot = firstSlotAtOrAfter(enforceableAfter, config);
  return { enforceableAfter, firstSlot, firstSlotMs: slotToPosixMs(firstSlot, config) };
}

// --- The chain tip ----------------------------------------------------------------------------

/** Anything that can say which block is the latest. */
export type TipProvider = {
  fetchLatestBlock(): Promise<{ slot: string | number | bigint }>;
};

/** A provider with a raw GET, as Mesh's `KoiosProvider` and `YaciProvider` have. */
export type GetProvider = { get(url: string): Promise<unknown> };

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

/** The tip as Koios reports it: `GET /tip` answers `[{ abs_slot, … }]`. */
export const koiosTip = (provider: GetProvider): TipProvider => ({
  fetchLatestBlock: async () => {
    const answer = await provider.get("tip");
    return { slot: field(Array.isArray(answer) ? answer[0] : undefined, "abs_slot") as string };
  },
});

/** The tip as Yaci Store on the devnet reports it: `GET /blocks/latest` answers `{ slot, … }`. */
export const latestBlockTip = (provider: GetProvider): TipProvider => ({
  fetchLatestBlock: async () => ({ slot: field(await provider.get("blocks/latest"), "slot") as string }),
});

/** The slot of the chain tip, as the provider reports it. Never the local clock. */
export async function tipSlot(provider: TipProvider): Promise<number> {
  const raw: unknown = (await provider.fetchLatestBlock()).slot;
  const slot =
    typeof raw === "bigint" || typeof raw === "number"
      ? Number(raw)
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  if (!Number.isSafeInteger(slot) || slot < 0)
    throw new SlotTimeError("the provider gave no slot for the chain tip");
  return slot;
}
