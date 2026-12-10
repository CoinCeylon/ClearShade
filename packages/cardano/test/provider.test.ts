import { ProviderError, type IFetcher, type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { createChainProvider, isOutage, tipWithFallback, withReadFallback } from "../src/index.js";

/*
 * The provider's fallback for reads, with both providers faked: nothing here contacts a network.
 */

const utxo: UTxO = {
  input: { txHash: "ab".repeat(32), outputIndex: 0 },
  output: { address: "addr_test1…", amount: [{ unit: "lovelace", quantity: "1" }] },
};

type Method = (...args: unknown[]) => Promise<unknown>;
type Fake = Record<
  "fetchUTxOs" | "fetchAddressUTxOs" | "fetchProtocolParameters" | "get" | "submitTx" | "evaluateTx",
  Method
> & {
  name: string;
};

/** A provider with the methods these tests use; each answers as told and counts its calls. */
function fake(name: string, behaviour: (method: string) => unknown): { provider: Fake; calls: string[] } {
  const calls: string[] = [];
  const answer =
    (method: string): Method =>
    // Providers also throw things that are not errors (JSON text, a bare response); the fake
    // throws them as they are.
    async () => {
      calls.push(method);
      const result = await Promise.resolve(behaviour(method));
      if (result instanceof Error || typeof result === "string" || isThrown(result)) throw unwrap(result);
      return result;
    };
  const provider: Fake = {
    name,
    fetchUTxOs: answer("fetchUTxOs"),
    fetchAddressUTxOs: answer("fetchAddressUTxOs"),
    fetchProtocolParameters: answer("fetchProtocolParameters"),
    get: answer("get"),
    submitTx: answer("submitTx"),
    evaluateTx: answer("evaluateTx"),
  };
  return { provider, calls };
}

/** `withReadFallback` over two fakes, which have only the methods the tests call. */
const fallback = (primary: Fake, second: Fake, options?: Parameters<typeof withReadFallback>[2]): Fake =>
  withReadFallback(primary as unknown as IFetcher, second as unknown as IFetcher, options) as unknown as Fake;

const THROWN = Symbol("thrown");
const thrown = (value: unknown) => ({ [THROWN]: value });
const isThrown = (value: unknown): value is { [THROWN]: unknown } =>
  typeof value === "object" && value !== null && THROWN in value;
const unwrap = (value: unknown): unknown => (isThrown(value) ? value[THROWN] : value);

const down = (status: number) =>
  new ProviderError(`status ${status}`, { kind: status === 429 ? "rateLimited" : "unavailable", status });

describe("reads fall back when the first provider is down", () => {
  it.each<[string, unknown]>([
    ["a 500", down(500)],
    ["a 503", down(503)],
    ["a 429", down(429)],
    ["a plain error carrying status 502", Object.assign(new Error("bad gateway"), { status: 502 })],
    ["an error whose response carries status 503", thrown({ response: { status: 503 } })],
    ["the JSON text some providers throw, with status 500", JSON.stringify({ status: 500, data: "boom" })],
    [
      "a connection that was refused",
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ],
    ["a connection that timed out", Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })],
    ["an aborted request", Object.assign(new Error("aborted"), { name: "AbortError" })],
    ["a failed fetch", new TypeError("fetch failed")],
  ])("after %s, the read succeeds through the fallback", async (_, failure) => {
    const blockfrost = fake("blockfrost", () => failure);
    const koios = fake("koios", () => [utxo]);
    const fellBack: string[] = [];
    const provider = fallback(blockfrost.provider, koios.provider, {
      onFallback: (method) => fellBack.push(method),
    });
    await expect(provider.fetchUTxOs("ab".repeat(32), 0)).resolves.toEqual([utxo]);
    expect(blockfrost.calls).toEqual(["fetchUTxOs"]);
    expect(koios.calls).toEqual(["fetchUTxOs"]);
    expect(fellBack).toEqual(["fetchUTxOs"]);
  });

  it("falls back when the first provider does not answer in time", async () => {
    const slow = fake("blockfrost", () => []);
    slow.provider.fetchAddressUTxOs = () => new Promise(() => undefined);
    const koios = fake("koios", () => [utxo]);
    const provider = fallback(slow.provider, koios.provider, { timeoutMs: 20 });
    await expect(provider.fetchAddressUTxOs("addr_test1…")).resolves.toEqual([utxo]);
    expect(koios.calls).toEqual(["fetchAddressUTxOs"]);
  });

  it("passes the same arguments to the fallback", async () => {
    const blockfrost = fake("blockfrost", () => down(503));
    const seen: unknown[][] = [];
    const koios = fake("koios", () => []);
    koios.provider.fetchAddressUTxOs = (...args: unknown[]) => {
      seen.push(args);
      return Promise.resolve([utxo]);
    };
    const provider = fallback(blockfrost.provider, koios.provider);
    await provider.fetchAddressUTxOs("addr_test1…", "unit");
    expect(seen).toEqual([["addr_test1…", "unit"]]);
  });

  it("does not ask the fallback while the first provider answers", async () => {
    const blockfrost = fake("blockfrost", () => [utxo]);
    const koios = fake("koios", () => []);
    const provider = fallback(blockfrost.provider, koios.provider);
    await expect(provider.fetchUTxOs("ab".repeat(32))).resolves.toEqual([utxo]);
    await expect(provider.get("tip")).resolves.toEqual([utxo]);
    expect(koios.calls).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["not found", new ProviderError("no such output", { kind: "notFound", status: 404 })],
    ["a wrong key", new ProviderError("forbidden", { kind: "unauthorized", status: 403 })],
    ["a refused request", new ProviderError("bad request", { kind: "invalidRequest", status: 400 })],
    ["a plain 404", Object.assign(new Error("not found"), { status: 404 })],
    ["a fault in a program", new RangeError("a bug")],
  ])("gives the first provider's own answer for %s, without asking the fallback", async (_, failure) => {
    const blockfrost = fake("blockfrost", () => failure);
    const koios = fake("koios", () => [utxo]);
    const provider = fallback(blockfrost.provider, koios.provider);
    await expect(provider.fetchUTxOs("ab".repeat(32))).rejects.toBe(failure);
    expect(koios.calls).toEqual([]);
  });

  it("never sends a submission or an evaluation to the fallback", async () => {
    const blockfrost = fake("blockfrost", () => down(503));
    const koios = fake("koios", () => "would have been submitted twice");
    const provider = fallback(blockfrost.provider, koios.provider);
    await expect(provider.submitTx()).rejects.toThrow("status 503");
    await expect(provider.evaluateTx()).rejects.toThrow("status 503");
    expect(koios.calls).toEqual([]);
  });

  it("gives the fallback's failure when both are down", async () => {
    const blockfrost = fake("blockfrost", () => down(503));
    const koios = fake("koios", () => down(429));
    const provider = fallback(blockfrost.provider, koios.provider);
    await expect(provider.fetchProtocolParameters()).rejects.toThrow("status 429");
  });

  it("keeps what is not a function as it is", () => {
    const blockfrost = fake("blockfrost", () => []);
    const provider = fallback(blockfrost.provider, fake("koios", () => []).provider);
    expect(provider.name).toBe("blockfrost");
  });
});

describe("the tip falls back like any other read", () => {
  it("comes from the first source while it answers", async () => {
    let asked = 0;
    const tip = tipWithFallback(
      () => Promise.resolve(100),
      () => {
        asked += 1;
        return Promise.resolve(200);
      },
    );
    await expect(tip()).resolves.toBe(100);
    expect(asked).toBe(0);
  });

  it("comes from the second source when the first is down, busy or silent", async () => {
    await expect(
      tipWithFallback(
        () => Promise.reject(down(503)),
        () => Promise.resolve(200),
      )(),
    ).resolves.toBe(200);
    await expect(
      tipWithFallback(
        () => Promise.reject(down(429)),
        () => Promise.resolve(200),
      )(),
    ).resolves.toBe(200);
    await expect(
      tipWithFallback(
        () => new Promise(() => undefined),
        () => Promise.resolve(200),
        20,
      )(),
    ).resolves.toBe(200);
  });

  it("gives the first source's own failure when it is not an outage", async () => {
    const failure = new ProviderError("forbidden", { kind: "unauthorized", status: 403 });
    let asked = 0;
    const tip = tipWithFallback(
      () => Promise.reject(failure),
      () => {
        asked += 1;
        return Promise.resolve(200);
      },
    );
    await expect(tip()).rejects.toBe(failure);
    expect(asked).toBe(0);
  });
});

describe("isOutage", () => {
  it.each<[string, unknown, boolean]>([
    ["null", null, false],
    ["text that is not JSON", "nope", false],
    ["JSON text without a status", JSON.stringify({ data: 1 }), false],
    ["JSON text with status 429", JSON.stringify({ status: 429 }), true],
    ["JSON text with status 404", JSON.stringify({ status: 404 }), false],
    ["status 499", { status: 499 }, false],
    ["status 500", { status: 500 }, true],
    ["status 599", { status: 599 }, true],
    ["status 428", { status: 428 }, false],
    ["status 429", { status: 429 }, true],
    ["status 430", { status: 430 }, false],
    ["a TypeError that is not a failed fetch", new TypeError("x is not a function"), false],
    [
      "a retryable provider error of another kind",
      new ProviderError("x", { kind: "rejected", retryable: true }),
      false,
    ],
  ])("%s", (_, error, expected) => {
    expect(isOutage(error)).toBe(expected);
  });
});

describe("createChainProvider", () => {
  it("makes a provider for Preprod and for the devnet without contacting anything", () => {
    const realFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = () => {
      requests += 1;
      return Promise.reject(new Error("no network in tests"));
    };
    try {
      for (const provider of [
        createChainProvider("preprod"),
        createChainProvider("preprod", { koiosToken: "not-a-real-token" }),
        // A made-up project name: Mesh reads only its first letters, for the network.
        createChainProvider("preprod", { blockfrostProjectId: "preprod-not-a-project", timeoutMs: 50 }),
        createChainProvider("devnet"),
        createChainProvider("devnet", {
          yaciStoreUrl: "http://localhost:18080/api/v1/",
          yaciAdminUrl: "http://localhost:20000",
        }),
      ]) {
        expect(typeof provider.tipSlot).toBe("function");
        expect(typeof provider.fetchAddressUTxOs).toBe("function");
        expect(typeof provider.fetchUTxOs).toBe("function");
        expect(typeof provider.submitTx).toBe("function");
        expect(typeof provider.evaluateTx).toBe("function");
      }
      expect(requests).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
