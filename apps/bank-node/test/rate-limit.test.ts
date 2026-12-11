import { describe, expect, it } from "vitest";

import { createRateLimiter } from "../src/auth/rate-limit.js";

describe("the attempt limiter", () => {
  const limiter = (limit: number, windowMs: number) => {
    const clock = { at: 10_000 };
    return { clock, limiter: createRateLimiter({ limit, windowMs, now: () => clock.at }) };
  };

  it("allows the limit and refuses the next attempt in the window", () => {
    const { limiter: attempts } = limiter(3, 60_000);
    expect([1, 2, 3, 4, 5].map(() => attempts.take("a").allowed)).toEqual([true, true, true, false, false]);
  });

  it("says how long is left in the window, rounded up, never less than a second", () => {
    const { limiter: attempts, clock } = limiter(1, 60_000);
    expect(attempts.take("a")).toEqual({ allowed: true, retryAfterSeconds: 60 });
    clock.at += 30_500;
    expect(attempts.take("a")).toEqual({ allowed: false, retryAfterSeconds: 30 });
    clock.at += 29_400;
    expect(attempts.take("a")).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it("starts a new window when the old one has ended, not before", () => {
    const { limiter: attempts, clock } = limiter(1, 60_000);
    attempts.take("a");
    clock.at += 59_999;
    expect(attempts.take("a").allowed).toBe(false);
    clock.at += 1;
    expect(attempts.take("a").allowed).toBe(true);
    expect(attempts.take("a").allowed).toBe(false);
  });

  it("counts each key by itself", () => {
    const { limiter: attempts } = limiter(1, 60_000);
    expect(attempts.take("a").allowed).toBe(true);
    expect(attempts.take("b").allowed).toBe(true);
    expect(attempts.take("a").allowed).toBe(false);
  });

  it("forgets a key that is reset", () => {
    const { limiter: attempts } = limiter(1, 60_000);
    attempts.take("a");
    attempts.reset("a");
    expect(attempts.take("a").allowed).toBe(true);
  });

  it("refuses new keys when its table is full, so that filling it cannot switch the limit off", () => {
    const { limiter: attempts, clock } = limiter(1, 60_000);
    for (let index = 0; index < 50_000; index += 1) attempts.take(`key-${index}`);
    expect(attempts.take("one-more")).toEqual({ allowed: false, retryAfterSeconds: 60 });
    // A key already in the table is still counted as before.
    expect(attempts.take("key-1").allowed).toBe(false);
    // Once the old windows have ended there is room again.
    clock.at += 60_000;
    expect(attempts.take("one-more").allowed).toBe(true);
  });
});
