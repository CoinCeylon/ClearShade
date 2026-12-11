import { describe, expect, it } from "vitest";

import { nextWebhookAttempt } from "../../src/webhooks/schedule.js";

const NOW = 1_700_000_000_000;

describe("webhook retries", () => {
  it("waits longer after each failure and stops at the tenth", () => {
    const first = nextWebhookAttempt(1, NOW, 0.5);
    const second = nextWebhookAttempt(2, NOW, 0.5);
    expect(first.status).toBe("pending");
    expect(second.nextAttemptAt.getTime() - NOW).toBe((first.nextAttemptAt.getTime() - NOW) * 2);
    expect(nextWebhookAttempt(10, NOW, 0.5)).toEqual({ status: "dead", nextAttemptAt: new Date(NOW) });
  });

  it("moves the wait by at most a fifth", () => {
    const calm = nextWebhookAttempt(1, NOW, 0.5).nextAttemptAt.getTime() - NOW;
    const early = nextWebhookAttempt(1, NOW, 0).nextAttemptAt.getTime() - NOW;
    const late = nextWebhookAttempt(1, NOW, 1).nextAttemptAt.getTime() - NOW;
    expect(early).toBe(Math.round(calm * 0.8));
    expect(late).toBe(Math.round(calm * 1.2));
  });
});
