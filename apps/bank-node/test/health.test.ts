import { afterEach, describe, expect, it } from "vitest";

import {
  createReadinessChecks,
  DEPENDENCY_CHECKS,
  formatDust,
  READINESS_CHECKS,
  type FetchLike,
  type Readiness,
} from "../src/health.js";
import type { MidnightStatus } from "../src/midnight/client.js";
import {
  expectProblem,
  passingReadiness,
  READY_WALLET,
  secretForms,
  testApp,
  TEST_SECRETS,
  type TestApp,
} from "./helpers.js";

let current: TestApp | undefined;
afterEach(async () => {
  await current?.app.close();
  current = undefined;
});

async function appWith(readiness: Readiness, readinessTimeoutMs = 2000): Promise<TestApp> {
  current = await testApp({ deps: { readiness, readinessTimeoutMs } });
  return current;
}

const failing = (name: (typeof DEPENDENCY_CHECKS)[number], error: Error): Readiness => {
  const readiness = passingReadiness();
  readiness.checks[name] = () => Promise.reject(error);
  return readiness;
};

describe("GET /healthz", () => {
  it("says the process is up without touching any dependency", async () => {
    const readiness = passingReadiness();
    let touched = 0;
    for (const name of DEPENDENCY_CHECKS)
      readiness.checks[name] = () => {
        touched += 1;
        return Promise.reject(new Error("down"));
      };
    const { app } = await appWith(readiness);

    const response = await app.inject({ method: "GET", url: "/healthz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(touched).toBe(0);
  });
});

describe("GET /readyz", () => {
  it("is ready when every dependency answers and the wallet is synced", async () => {
    const { app } = await appWith(passingReadiness());

    const response = await app.inject({ method: "GET", url: "/readyz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ready",
      checks: {
        database: "ok",
        platform: "ok",
        koios: "ok",
        proofServer: "ok",
        midnightIndexer: "ok",
        midnightWallet: "ok",
      },
      midnight: { dust: "500.000000", lowDust: false, member: true },
      warnings: [],
    });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("checks the six things the issue names", () => {
    expect(READINESS_CHECKS).toEqual([
      "database",
      "platform",
      "koios",
      "proofServer",
      "midnightIndexer",
      "midnightWallet",
    ]);
  });

  it("readyz_reports_failing_dependency: names the proof server when it is stopped, and only it", async () => {
    const down = Object.assign(
      new Error(`connect ECONNREFUSED http://127.0.0.1:6300 ${TEST_SECRETS.memberSecret}`),
      {
        code: "ECONNREFUSED",
      },
    );
    const { app, logs } = await appWith(failing("proofServer", down));

    const response = await app.inject({ method: "GET", url: "/readyz" });

    const problem = expectProblem(response, 503, "dependency-unavailable");
    expect(problem.title).toBe("The bank node is not ready");
    expect(problem.detail).toBe("Failing checks: proofServer.");
    expect(problem.errors).toEqual([{ path: "proofServer", message: "unavailable" }]);
    // The caller learns which dependency, and nothing about where it is or what it said.
    expect(response.body).not.toContain("6300");
    expect(response.body).not.toContain("ECONNREFUSED");
    // The log has the check's name and the error's code, never its message.
    const warning = logs.records().find((record) => record.msg === "readiness check failed");
    expect(warning).toMatchObject({ check: "proofServer", reason: "ECONNREFUSED", level: 40 });
    expect(logs.text).not.toContain("127.0.0.1:6300");
    for (const form of secretForms()) expect(logs.text).not.toContain(form);
  });

  it.each(DEPENDENCY_CHECKS)("names %s when it alone fails", async (name) => {
    const { app } = await appWith(failing(name, new Error("down")));
    const problem = expectProblem(
      await app.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );
    expect(problem.errors).toEqual([{ path: name, message: "unavailable" }]);
  });

  it("names every failing dependency, in a fixed order", async () => {
    const readiness = failing("koios", new Error("down"));
    readiness.checks.database = () => Promise.reject(new Error("down"));
    readiness.wallet = () => Promise.resolve({ ...READY_WALLET, phase: "syncing", synced: false });
    const { app } = await appWith(readiness);

    const problem = expectProblem(
      await app.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );

    expect(problem.detail).toBe("Failing checks: database, koios, midnightWallet.");
  });

  it.each(["opening", "syncing", "joining", "failed", "stopped"] as const)(
    "is not ready while the wallet is %s",
    async (phase) => {
      const readiness = passingReadiness({ phase, synced: false, dust: null, lowDust: false, member: null });
      const { app, logs } = await appWith(readiness);

      const problem = expectProblem(
        await app.inject({ method: "GET", url: "/readyz" }),
        503,
        "dependency-unavailable",
      );

      expect(problem.errors).toEqual([{ path: "midnightWallet", message: "unavailable" }]);
      expect(logs.records().find((record) => record.check === "midnightWallet")).toMatchObject({
        reason: `WALLET_${phase.toUpperCase()}`,
      });
    },
  );

  it("is not ready when the wallet's state cannot be read at all", async () => {
    const readiness = passingReadiness();
    readiness.wallet = () => Promise.reject(new Error("the facade is gone"));
    const { app } = await appWith(readiness);
    const problem = expectProblem(
      await app.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );
    expect(problem.errors).toEqual([{ path: "midnightWallet", message: "unavailable" }]);
  });

  it("fails a dependency that does not answer in time, and tells it to stop", async () => {
    let aborted = false;
    const readiness = passingReadiness();
    readiness.checks.midnightIndexer = (signal) =>
      new Promise<void>(() => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
      });
    const { app, logs } = await appWith(readiness, 50);

    const started = Date.now();
    const problem = expectProblem(
      await app.inject({ method: "GET", url: "/readyz" }),
      503,
      "dependency-unavailable",
    );

    expect(Date.now() - started).toBeLessThan(1500);
    expect(problem.errors).toEqual([{ path: "midnightIndexer", message: "unavailable" }]);
    expect(aborted).toBe(true);
    expect(logs.records().find((record) => record.check === "midnightIndexer")).toMatchObject({
      reason: "timeout",
    });
  });

  it("runs the checks at once, not one after another", async () => {
    const readiness = passingReadiness();
    for (const name of DEPENDENCY_CHECKS)
      readiness.checks[name] = () => new Promise((resolve) => setTimeout(resolve, 120));
    const { app } = await appWith(readiness);

    const started = Date.now();
    const response = await app.inject({ method: "GET", url: "/readyz" });

    expect(response.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(5 * 120);
  });

  it.each<[string, Partial<MidnightStatus>, string[], unknown]>([
    [
      "low DUST",
      { dust: 3n * 10n ** 15n, lowDust: true },
      ["low_dust"],
      { dust: "3.000000", lowDust: true, member: true },
    ],
    ["unknown DUST", { dust: null }, ["dust_unknown"], { dust: null, lowDust: false, member: true }],
    [
      "a bank that is not in the member tree",
      { member: false },
      ["not_a_registry_member"],
      { dust: "500.000000", lowDust: false, member: false },
    ],
  ])("stays ready but warns about %s", async (_what, status, warnings, midnight) => {
    const { app, logs } = await appWith(passingReadiness({ ...READY_WALLET, ...status }));

    const response = await app.inject({ method: "GET", url: "/readyz" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ready", warnings, midnight });
    expect(
      logs.records().find((record) => record.msg === "the bank node is ready, with warnings"),
    ).toMatchObject({
      warnings,
      level: 40,
    });
  });

  it("logs health probes at debug, so they do not fill the log", async () => {
    const { app, logs } = await appWith(passingReadiness());
    await app.inject({ method: "GET", url: "/healthz" });
    await app.inject({ method: "GET", url: "/readyz" });
    expect(logs.records().filter((record) => record.msg === "request completed")).toEqual([]);
  });
});

describe("formatDust", () => {
  it("prints Specks as DUST with six decimal places", () => {
    expect(formatDust(0n)).toBe("0.000000");
    expect(formatDust(10n ** 15n)).toBe("1.000000");
    expect(formatDust(1_234_567_891_234_567n)).toBe("1.234567");
    expect(formatDust(999_999_999n)).toBe("0.000000");
    expect(formatDust(60n * 10n ** 15n + 5n * 10n ** 14n)).toBe("60.500000");
  });
});

describe("the real readiness checks", () => {
  type Call = { url: string; method: string; headers: Record<string, string>; body?: string };
  const ADDRESSES = {
    platformApiUrl: "http://127.0.0.1:4000/",
    koiosUrl: "https://preprod.koios.rest/api/v1",
    proofServerUrl: "http://127.0.0.1:6300",
    midnightIndexerUrl: "http://127.0.0.1:8088/api/v4/graphql",
  };

  function checksWith(
    answer: (call: Call) => { ok: boolean; status: number; body?: unknown },
    token?: string,
  ) {
    const calls: Call[] = [];
    const queries: string[] = [];
    const fetchImpl: FetchLike = (url, init) => {
      const call = {
        url,
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
      };
      calls.push(call);
      const reply = answer(call);
      return Promise.resolve({ ok: reply.ok, status: reply.status, json: () => Promise.resolve(reply.body) });
    };
    const pool = {
      query: (text: string) => {
        queries.push(text);
        return Promise.resolve();
      },
    };
    const checks = createReadinessChecks(
      { ...ADDRESSES, ...(token ? { koiosApiToken: token } : {}) },
      pool,
      fetchImpl,
    );
    return { checks, calls, queries };
  }
  const signal = () => AbortSignal.timeout(2000);
  const ok = () => ({ ok: true, status: 200, body: { data: { __typename: "Query" } } });

  it("asks each dependency the cheapest question it answers", async () => {
    const { checks, calls, queries } = checksWith(ok);

    for (const name of DEPENDENCY_CHECKS) await expect(checks[name](signal())).resolves.toBeUndefined();

    // A table of the node's own, so that a database without the migrations is not ready.
    expect(queries).toEqual(["select 1 from officers limit 1"]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "GET http://127.0.0.1:4000/healthz",
      "GET https://preprod.koios.rest/api/v1/tip",
      "GET http://127.0.0.1:6300/health",
      "POST http://127.0.0.1:8088/api/v4/graphql",
    ]);
    expect(calls[3]?.body).toBe('{"query":"{ __typename }"}');
  });

  it("sends no credential to the platform's health probe, and the Koios token to Koios only", async () => {
    const { checks, calls } = checksWith(ok, "koios-test-token-123456");
    for (const name of DEPENDENCY_CHECKS) await checks[name](signal());
    expect(calls.map((call) => call.headers.authorization)).toEqual([
      undefined,
      "Bearer koios-test-token-123456",
      undefined,
      undefined,
    ]);
  });

  it.each(["platform", "koios", "proofServer", "midnightIndexer"] as const)(
    "fails %s when it answers with an error status",
    async (name) => {
      const { checks } = checksWith(() => ({ ok: false, status: 502 }));
      await expect(checks[name](signal())).rejects.toMatchObject({ code: "HTTP_502" });
    },
  );

  it("fails the indexer when its answer is not a GraphQL answer", async () => {
    const { checks } = checksWith(() => ({ ok: true, status: 200, body: { errors: [{ message: "no" }] } }));
    await expect(checks.midnightIndexer(signal())).rejects.toMatchObject({ code: "NO_GRAPHQL_ANSWER" });
  });

  it("fails the database when its query fails", async () => {
    const checks = createReadinessChecks(
      ADDRESSES,
      {
        query: () =>
          Promise.reject(Object.assign(new Error('relation "officers" does not exist'), { code: "42P01" })),
      },
      () => Promise.reject(new Error("not called")),
    );
    await expect(checks.database(signal())).rejects.toMatchObject({ code: "42P01" });
  });
});
