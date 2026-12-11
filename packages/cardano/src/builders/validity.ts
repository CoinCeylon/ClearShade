import {
  firstSlotAfter,
  firstSlotAtOrAfter,
  slotToPosixMs,
  SlotTimeError,
  upperSlotBefore,
  type SlotConfig,
} from "../time.js";
import { ValidityWindowError, type Purpose, type Validity, type ValidityWindows } from "./types.js";

/*
 * The validity range of a built transaction (DESIGN §5.6). Every transaction has a finite range
 * that starts at the chain tip: a signed transaction that nobody submitted cannot land later.
 *
 * What each end means, because the validators' time rules depend on it:
 *   - `fromSlot` goes to `invalidBefore`. The transaction is valid in that slot (inclusive), and a
 *     validator sees the lower bound as the start of that slot, marked inclusive.
 *   - `toSlot` goes to `invalidHereafter`. The transaction is not valid in that slot (exclusive),
 *     and a validator sees the upper bound as the start of that slot.
 *
 * Nothing here reads a clock. The tip is a slot the caller read from the chain.
 */

const MINUTE = 60_000;

/** Pledge: exactly ten minutes, so a signed pledge cannot land after the bank gave up on it (§7.1). */
export const PLEDGE_WINDOW_MS = 10 * MINUTE;

/** Every other purpose, unless the context says otherwise. */
export const DEFAULT_WINDOW_MS = 30 * MINUTE;

/** ConfirmRelease: two hours, because three parties sign it one after another (#38). */
export const CONFIRM_RELEASE_WINDOW_MS = 120 * MINUTE;

export const DEFAULT_VALIDITY_WINDOWS: ValidityWindows = Object.freeze({
  issue: DEFAULT_WINDOW_MS,
  transfer: DEFAULT_WINDOW_MS,
  pledge: PLEDGE_WINDOW_MS,
  list: DEFAULT_WINDOW_MS,
  buy: DEFAULT_WINDOW_MS,
  releasePledge: DEFAULT_WINDOW_MS,
  enforce: DEFAULT_WINDOW_MS,
  cancelListing: DEFAULT_WINDOW_MS,
  confirmRelease: CONFIRM_RELEASE_WINDOW_MS,
  surrender: DEFAULT_WINDOW_MS,
  refusedTransferDemo: DEFAULT_WINDOW_MS,
  depositMint: DEFAULT_WINDOW_MS,
  depositBurn: DEFAULT_WINDOW_MS,
});

/**
 * No range ends later than this after the tip. A node converts slots to time only within its
 * forecast horizon, about 36 hours on Preprod; a script transaction that ends beyond it is refused.
 */
export const MAX_AHEAD_MS = 36 * 60 * MINUTE;

/** A range shorter than this cannot be signed by every party and submitted in time. */
export const MIN_VALIDITY_MS = MINUTE;

export type ValidityRequest = {
  /** How long the transaction stays valid, in milliseconds: a whole number of slots. */
  windowMs: number;
  /**
   * A time the range must end strictly before (a listing's `expires_at`). The range is cut short
   * to end at least one whole slot before it, which satisfies the validators' `valid_before`
   * whichever way the ledger marks the upper bound.
   */
  endsBeforeMs?: bigint;
  /**
   * A time the lower bound must be at or after (a pledge's `enforceable_after`, for Enforce). The
   * range starts at the first slot that begins at or after it: the earliest lower bound the
   * validator's `valid_from` accepts. That slot may be before the tip; the window still counts
   * from the tip.
   */
  startsAtOrAfterMs?: bigint;
  /**
   * A time the lower bound must be strictly after (a listing's `expires_at`, for a cancellation
   * by anyone). The range starts at the first slot that begins after it, which satisfies the
   * validator's `starts_after` whichever way the ledger marks the lower bound.
   */
  startsAfterMs?: bigint;
};

/**
 * The validity range for a transaction built when the chain tip is at slot `tip`.
 * @throws ValidityWindowError when no range of at least a minute fits, when the window is not a
 *   whole number of slots or reaches past the horizon, or when Pledge is asked for anything but
 *   ten minutes.
 */
export function validityFor(
  purpose: Purpose,
  tip: number,
  config: SlotConfig,
  request: ValidityRequest,
): Validity {
  const refuse = (message: string) => new ValidityWindowError(purpose, message);
  const { windowMs } = request;
  if (!Number.isSafeInteger(tip) || tip < config.zeroSlot)
    throw refuse(`the chain tip (slot ${tip}) is not a slot of this network`);
  if (purpose === "pledge" && windowMs !== PLEDGE_WINDOW_MS)
    throw refuse(`a Pledge is valid for exactly ${PLEDGE_WINDOW_MS / MINUTE} minutes`);
  if (!Number.isSafeInteger(windowMs) || windowMs % config.slotLength !== 0)
    throw refuse("a validity window must be a whole number of slots");
  if (windowMs > MAX_AHEAD_MS)
    throw refuse(
      `a validity window of ${windowMs} ms reaches past the ${MAX_AHEAD_MS / (60 * MINUTE)}-hour horizon`,
    );

  const slots = (ms: number) => ms / config.slotLength;
  try {
    let fromSlot = tip;
    if (request.startsAtOrAfterMs !== undefined)
      fromSlot = firstSlotAtOrAfter(request.startsAtOrAfterMs, config);
    else if (request.startsAfterMs !== undefined) fromSlot = firstSlotAfter(request.startsAfterMs, config);
    // A lower bound in the past is still the earliest valid one; the window counts from now.
    const opens = Math.max(tip, fromSlot);
    let toSlot = opens + slots(windowMs);
    if (request.endsBeforeMs !== undefined)
      toSlot = Math.min(toSlot, upperSlotBefore(request.endsBeforeMs, config));

    if (toSlot - opens < slots(MIN_VALIDITY_MS))
      throw refuse(
        request.endsBeforeMs !== undefined
          ? "the deadline is less than a minute after the transaction could start: too near to sign and submit"
          : "the range is shorter than a minute",
      );
    if (toSlot - tip > slots(MAX_AHEAD_MS))
      throw refuse("the range would end past the horizon: it starts too far after the chain tip");
    return {
      fromSlot,
      toSlot,
      fromMs: slotToPosixMs(fromSlot, config),
      toMs: slotToPosixMs(toSlot, config),
    };
  } catch (error) {
    // A deadline or a start before the network's slots began, or far past them.
    if (error instanceof SlotTimeError) throw refuse(error.message);
    throw error;
  }
}

/** The window of a purpose: the context's, else the default. Pledge's is never the context's. */
export function windowFor(purpose: Purpose, windows: Partial<ValidityWindows> | undefined): number {
  if (purpose === "pledge") return PLEDGE_WINDOW_MS;
  return windows?.[purpose] ?? DEFAULT_VALIDITY_WINDOWS[purpose];
}
