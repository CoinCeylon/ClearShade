import { afterEach, describe, expect, it } from "vitest";

import {
  READINESS_CHECKS,
  type ReadinessCheck,
  type ReadinessCheckName,
  type ReadinessChecks,
} from "../src/plugins/health.js";
import type { App } from "../src/app.js";
import { expectProblem, passingChecks, testApp } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function withChecks(readiness: ReadinessChecks, readinessTimeoutMs?: number) {
  const built = await testApp({
    env: { LOG_LEVEL: "debug" },
    deps: { readiness, ...(readinessTimeoutMs === undefined ? {} : { readinessTimeoutMs }) },
  });
  app = built.app;
  return built;
}

/** The four checks, each made by the same function. */
function everyCheck(make: (name: ReadinessCheckName) => ReadinessCheck): ReadinessChecks {
  return {
    database: make("database"),
    koios: make("koios"),
    proofServer: make("proofServer"),
    midnightIndexer: make("midnightIndexer"),
  };
}

/** An upstream failure whose text must never reach a caller. */
const upstreamFailure = () =>
  Promise.reject(new Error("connect ECONNREFUSED http://internal-host:6300/health key=upstream-detail"));

describe("GET /healthz", () => {
  it("healthz_returns_ok", async () => {
    let called = 0;
    const counting = everyCheck(() => () => {
      called += 1;
      return upstreamFailure();
    });
    await withChecks(counting);

    const response = await app!.inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(response.headers["cache-control"]).toBe("no-store");
    // The process answers for itself: no dependency is asked.
    expect(called).toBe(0);
  });
});

describe("GET /readyz", () => {
  it("readyz_reports_each_dependency", async () => {
    const started: string[] = [];
    const release: (() => void)[] = [];
    const waiting = everyCheck(
      (name) => () =>
        new Promise<void>((resolve) => {
          started.push(name);
          release.push(resolve);
        }),
    );
    await withChecks(waiting);

    const pending = app!.inject({ method: "GET", url: "/readyz" });
    // All four are started before any has answered: they run at once, not one after another.
    await expect.poll(() => started.length).toBe(4);
    expect([...started].sort()).toEqual([...READINESS_CHECKS].sort());
    for (const done of release) done();

    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ready",
      checks: { database: "ok", koios: "ok", proofServer: "ok", midnightIndexer: "ok" },
    });
  });

  it("readyz_returns_503_when_one_fails", async () => {
    for (const failing of READINESS_CHECKS) {
      const { logs } = await withChecks({ ...passingChecks(), [failing]: upstreamFailure });
      const response = await app!.inject({ method: "GET", url: "/readyz" });

      const problem = expectProblem(response, 503, "dependency-unavailable");
      expect(problem.errors, failing).toEqual([{ path: failing, message: "unavailable" }]);
      expect(problem.detail, failing).toBe(`Failing checks: ${failing}.`);
      // Names only: nothing of the upstream error, in the answer or in the log.
      for (const text of [response.body, logs.text]) {
        expect(text).not.toContain("internal-host");
        expect(text).not.toContain("upstream-detail");
        expect(text).not.toContain("ECONNREFUSED");
      }
      expect(
        logs.records().some((line) => line.msg === "readiness check failed" && line.check === failing),
      ).toBe(true);
      await app!.close();
    }
  });

  it("names every failing check when several fail", async () => {
    await withChecks({ ...passingChecks(), database: upstreamFailure, proofServer: upstreamFailure });
    const problem = expectProblem(
      await app!.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );
    expect(problem.errors?.map((entry) => entry.path)).toEqual(["database", "proofServer"]);
  });

  it("fails a check that does not answer in time, and tells it to stop", async () => {
    let aborted = false;
    const hanging = (signal: AbortSignal) =>
      new Promise<void>(() => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
      });
    await withChecks({ ...passingChecks(), midnightIndexer: hanging }, 40);

    const before = Date.now();
    const response = await app!.inject({ method: "GET", url: "/readyz" });
    const problem = expectProblem(response, 503, "dependency-unavailable");
    expect(problem.errors).toEqual([{ path: "midnightIndexer", message: "unavailable" }]);
    expect(aborted).toBe(true);
    // The limit given (40 ms) was the one applied, not the 2 second default.
    expect(Date.now() - before).toBeLessThan(1500);
  });

  it("fails a check that throws before returning a promise", async () => {
    await withChecks({
      ...passingChecks(),
      koios: () => {
        throw new Error("thrown at once");
      },
    });
    const problem = expectProblem(
      await app!.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );
    expect(problem.errors).toEqual([{ path: "koios", message: "unavailable" }]);
  });

  it("gives each check 2 seconds unless told otherwise", async () => {
    const { READINESS_TIMEOUT_MS } = await import("../src/plugins/health.js");
    expect(READINESS_TIMEOUT_MS).toBe(2000);
  });

  it("logs health probes at debug, not info", async () => {
    const { logs } = await withChecks(passingChecks());
    await app!.inject({ method: "GET", url: "/healthz" });
    await app!.inject({ method: "GET", url: "/readyz" });
    await app!.inject({ method: "GET", url: "/v1/ping" });
    const completed = logs.records().filter((line) => line.msg === "request completed");
    expect(completed.map((line) => [line.route, line.level])).toEqual([
      ["/healthz", 20],
      ["/readyz", 20],
      ["/v1/ping", 30],
    ]);
  });
});
