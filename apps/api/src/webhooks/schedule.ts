/** How long to wait after a failed delivery (issue #58). Attempt 10 is the last. */

const BASE_MS = 30_000;
const CAP_MS = 60 * 60 * 1000;
export const WEBHOOK_DEAD_AFTER = 10;

/**
 * `attempts` is how many failures there have been, including this one. `jitter` is 0 to 1 and
 * moves the wait by up to a fifth either way.
 */
export function nextWebhookAttempt(
  attempts: number,
  nowMs: number,
  jitter: number,
): { status: "pending" | "dead"; nextAttemptAt: Date } {
  if (attempts >= WEBHOOK_DEAD_AFTER) return { status: "dead", nextAttemptAt: new Date(nowMs) };
  const exponent = Math.min(attempts - 1, 16);
  const base = Math.min(BASE_MS * 2 ** exponent, CAP_MS);
  const scale = 0.8 + 0.4 * Math.min(1, Math.max(0, jitter));
  return { status: "pending", nextAttemptAt: new Date(nowMs + Math.round(base * scale)) };
}
