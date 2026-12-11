/*
 * A small in-memory limit on attempts, for sign-in: at most `limit` attempts per key in a
 * window of `windowMs`. One process, one counter: enough for a bank node, which is one process
 * per bank. #39 puts the general API limits in front of the rest.
 */

export type RateLimiter = {
  /** Counts one attempt. `allowed` is false once the key has used its limit in this window. */
  take(key: string): { allowed: boolean; retryAfterSeconds: number };
  /** Forgets a key (after a successful sign-in). */
  reset(key: string): void;
};

/** Keys tracked at once. Beyond it, new keys are refused until old windows end. */
const MAX_KEYS = 50_000;

export function createRateLimiter(options: {
  limit: number;
  windowMs: number;
  now?: () => number;
}): RateLimiter {
  const now = options.now ?? Date.now;
  const windows = new Map<string, { started: number; count: number }>();

  const prune = (at: number) => {
    for (const [key, window] of windows) if (at - window.started >= options.windowMs) windows.delete(key);
  };

  return {
    take(key) {
      const at = now();
      let window = windows.get(key);
      if (window !== undefined && at - window.started >= options.windowMs) {
        windows.delete(key);
        window = undefined;
      }
      if (window === undefined) {
        if (windows.size >= MAX_KEYS) prune(at);
        // Still full: refuse, so that filling the table can never switch the limit off.
        if (windows.size >= MAX_KEYS)
          return { allowed: false, retryAfterSeconds: Math.ceil(options.windowMs / 1000) };
        window = { started: at, count: 0 };
        windows.set(key, window);
      }
      window.count += 1;
      const retryAfterSeconds = Math.max(1, Math.ceil((window.started + options.windowMs - at) / 1000));
      return { allowed: window.count <= options.limit, retryAfterSeconds };
    },
    reset(key) {
      windows.delete(key);
    },
  };
}
