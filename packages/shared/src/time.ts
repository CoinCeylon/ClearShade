export const HOUR_MS = 3_600_000;
export const WEEK_MS = 604_800_000;

/**
 * Rounds a POSIX-millisecond time up to the next multiple of `unitMs`, counted from the Unix epoch.
 * Used for `enforceable_after` (week by default, hour only in demo mode) and claim `expires_at`,
 * so on-chain values reveal only a rough tenor.
 */
export function roundUpTo(ms: number, unitMs: number): number {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError("ms must be a non-negative safe integer");
  if (!Number.isSafeInteger(unitMs) || unitMs <= 0)
    throw new RangeError("unitMs must be a positive safe integer");
  const rounded = Math.ceil(ms / unitMs) * unitMs;
  if (!Number.isSafeInteger(rounded)) throw new RangeError("rounded value is not a safe integer");
  return rounded;
}

export const roundUpToWeek = (ms: number): number => roundUpTo(ms, WEEK_MS);
export const roundUpToHour = (ms: number): number => roundUpTo(ms, HOUR_MS);
