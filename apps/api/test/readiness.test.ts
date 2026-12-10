import { describe, expect, it } from "vitest";

import { createReadinessChecks, type FetchLike } from "../src/readiness.js";

const CONFIG = {
  KOIOS_URL: "https://preprod.koios.rest/api/v1",
  KOIOS_API_TOKEN: undefined,
  PROOF_SERVER_URL: "http://127.0.0.1:6300",
  MIDNIGHT_INDEXER_URL: "http://127.0.0.1:8088/api/v4/graphql",
};

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

/** A stand-in for fetch that records what was asked and answers as told. Nothing leaves the process. */
function fakeFetch(answer: { ok?: boolean; status?: number; json?: unknown } = {}) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    return Promise.resolve({
      ok: answer.ok ?? true,
      status: answer.status ?? 200,
      json: () => Promise.resolve(answer.json),
    });
  };
  return { calls, fetchImpl };
}

const pool = (query: () => Promise<unknown>) => ({ query });
const signal = () => new AbortController().signal;

describe("createReadinessChecks", () => {
  it("database: runs select 1 on the pool", async () => {
    const queries: string[] = [];
    const checks = createReadinessChecks(
      CONFIG,
      {
        query: (text) => {
          queries.push(text);
          return Promise.resolve({ rows: [] });
        },
      },
      fakeFetch().fetchImpl,
    );
    await checks.database(signal());
    expect(queries).toEqual(["select 1"]);

    const failing = createReadinessChecks(
      CONFIG,
      pool(() => Promise.reject(new Error("no database"))),
      fakeFetch().fetchImpl,
    );
    await expect(failing.database(signal())).rejects.toThrow();
  });

  it("koios: asks for the chain tip, with the token only when there is one", async () => {
    const plain = fakeFetch();
    await createReadinessChecks(
      CONFIG,
      pool(() => Promise.resolve()),
      plain.fetchImpl,
    ).koios(signal());
    expect(plain.calls).toEqual([
      {
        url: "https://preprod.koios.rest/api/v1/tip",
        method: "GET",
        headers: { accept: "application/json" },
        body: undefined,
      },
    ]);

    const withToken = fakeFetch();
    await createReadinessChecks(
      { ...CONFIG, KOIOS_API_TOKEN: "placeholder-token" },
      pool(() => Promise.resolve()),
      withToken.fetchImpl,
    ).koios(signal());
    expect(withToken.calls[0]?.headers.authorization).toBe("Bearer placeholder-token");
  });

  it("proofServer: asks its health endpoint", async () => {
    const fake = fakeFetch();
    await createReadinessChecks(
      CONFIG,
      pool(() => Promise.resolve()),
      fake.fetchImpl,
    ).proofServer(signal());
    expect(fake.calls.map((call) => [call.method, call.url])).toEqual([
      ["GET", "http://127.0.0.1:6300/health"],
    ]);
  });

  it("midnightIndexer: sends a GraphQL query and needs a GraphQL answer", async () => {
    const fake = fakeFetch({ json: { data: { __typename: "Query" } } });
    const checks = createReadinessChecks(
      CONFIG,
      pool(() => Promise.resolve()),
      fake.fetchImpl,
    );
    await checks.midnightIndexer(signal());
    expect(fake.calls).toEqual([
      {
        url: "http://127.0.0.1:8088/api/v4/graphql",
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: '{"query":"{ __typename }"}',
      },
    ]);

    // Something answers 200 on that port, but it is not the indexer.
    for (const json of [{}, null, { data: null }, { errors: [{ message: "no" }] }]) {
      const other = createReadinessChecks(
        CONFIG,
        pool(() => Promise.resolve()),
        fakeFetch({ json }).fetchImpl,
      );
      await expect(other.midnightIndexer(signal())).rejects.toThrow();
    }
  });

  it("fails each HTTP check on an answer that is not 2xx, without the address in the error", async () => {
    const checks = createReadinessChecks(
      CONFIG,
      pool(() => Promise.resolve()),
      fakeFetch({ ok: false, status: 503 }).fetchImpl,
    );
    for (const name of ["koios", "proofServer", "midnightIndexer"] as const) {
      const error = await checks[name](signal()).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error, name).toBeInstanceOf(Error);
      expect((error as Error & { code: string }).code).toBe("HTTP_503");
      expect((error as Error).message).not.toMatch(/http:|https:|127\.0\.0\.1|koios/);
    }
  });

  it("passes the abort signal on, so a slow dependency is dropped", async () => {
    const seen: AbortSignal[] = [];
    const fetchImpl: FetchLike = (_url, init) => {
      seen.push(init.signal);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { __typename: "Query" } }),
      });
    };
    const checks = createReadinessChecks(
      CONFIG,
      pool(() => Promise.resolve()),
      fetchImpl,
    );
    const controller = new AbortController();
    await checks.koios(controller.signal);
    await checks.proofServer(controller.signal);
    await checks.midnightIndexer(controller.signal);
    expect(seen).toEqual([controller.signal, controller.signal, controller.signal]);
  });
});
