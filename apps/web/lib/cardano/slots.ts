/*
 * Slots and time on Cardano Preprod.
 *
 * Preprod started on 1 June 2022 with slots of 20 seconds, and changed to slots of one second at
 * slot 86,400, on 21 June 2022 at 00:00 UTC. From there a slot is one second, so the time of a
 * slot is a fixed offset from its number. (Mesh has the same figures as
 * `SLOT_CONFIG_NETWORK.preprod`; a test holds the two equal.)
 */

/** The first slot that is one second long. */
export const PREPROD_SHELLEY_SLOT = 86_400;
/** When that slot began, in milliseconds since 1970. */
export const PREPROD_SHELLEY_START_MS = 1_655_769_600_000;

/** When a Preprod slot begins, in milliseconds since 1970. Undefined for a slot before one-second slots. */
export function preprodSlotStart(slot: bigint): number | undefined {
  if (slot < BigInt(PREPROD_SHELLEY_SLOT) || slot > 1_000_000_000_000n) return undefined;
  return PREPROD_SHELLEY_START_MS + (Number(slot) - PREPROD_SHELLEY_SLOT) * 1000;
}

/** The Preprod slot that holds a moment given in milliseconds since 1970. */
export function preprodSlotAt(timeMs: number): number {
  return PREPROD_SHELLEY_SLOT + Math.floor((timeMs - PREPROD_SHELLEY_START_MS) / 1000);
}
