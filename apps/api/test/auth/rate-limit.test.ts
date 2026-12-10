import { afterEach, describe, expect, it } from "vitest";

import type { App } from "../../src/app.js";
import { expectProblem, testApp } from "../helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("rate limits", () => {
  it("answers the 301st request in a minute from one address with 429 and Retry-After", async () => {
    app = (await testApp()).app;
    const get = (remoteAddress: string, headers: Record<string, string> = {}) =>
      app!.inject({ method: "GET", url: "/v1/ping", headers, remoteAddress });
    for (let count = 1; count <= 300; count += 1) {
      const response = await get("10.9.0.1");
      if (response.statusCode !== 200) throw new Error(`request ${count} answered ${response.statusCode}`);
    }
    const next = await get("10.9.0.1");
    const problem = expectProblem(next, 429, "rate-limited");
    expect(problem.title).toBe("Too many requests");
    const wait = Number(next.headers["retry-after"]);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);

    // Another address has a count of its own.
    expect((await get("10.9.0.2")).statusCode).toBe(200);
    // The health routes are not counted and not limited.
    for (const url of ["/healthz", "/readyz"])
      expect((await app.inject({ method: "GET", url, remoteAddress: "10.9.0.1" })).statusCode, url).toBe(200);
    // The web app may read how long to wait.
    const fromWeb = await get("10.9.0.1", { origin: "http://localhost:3000" });
    expect(fromWeb.statusCode).toBe(429);
    expect(fromWeb.headers["access-control-expose-headers"]).toBe("x-request-id, retry-after");
  });

  it("does not count health probes against the address that sends them", async () => {
    app = (await testApp()).app;
    for (let count = 0; count < 320; count += 1)
      await app.inject({ method: "GET", url: "/healthz", remoteAddress: "10.9.0.3" });
    expect((await app.inject({ method: "GET", url: "/v1/ping", remoteAddress: "10.9.0.3" })).statusCode).toBe(
      200,
    );
  });
});
