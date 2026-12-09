// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { assetUtxos, ChainError, tip } from "@/lib/chain/koios";
import { readRegistry, readTitle } from "@/lib/chain/read";

import * as f from "./chain-fixtures";
// Recorded from Koios Preprod on 9 Dec 2026: the tip, and `asset_utxos` with `_extended: true`
// for another project's token that sits at a script address with an inline datum.
import recordedUtxos from "./fixtures/koios-asset-utxos.json";
import recordedTip from "./fixtures/koios-tip.json";
import { json, stubApi } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const failure = (attempt: Promise<unknown>) =>
  attempt.then(
    () => "no error",
    (error: unknown) => (error instanceof ChainError ? error.reason : `other: ${String(error)}`),
  );

describe("the Koios client", () => {
  it("reads a recorded tip", async () => {
    stubApi({ "GET /api/chain/tip": json(200, recordedTip) });
    expect((await tip()).data).toEqual({ blockHeight: 5508921, blockTime: 1796820862 });
  });

  it("reads a recorded answer for a token with an inline datum", async () => {
    const { calls } = stubApi({ "POST /api/chain/asset_utxos": json(200, recordedUtxos) });
    const policy = "83d66490b8660a266fb663c3362a2ad0da3cb5ad339036305045bb3c";
    const { data } = await assetUtxos([[policy, ""]]);

    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      txHash: "9df1c4f3ee8ad9d9b34f419d7dbaadea66926c98f8514b8b22ae691028e8a32c",
      txIndex: 0,
      address: "addr_test1wzpaveyshpnq5fn0ke3uxd329tgd509445eeqd3s2pzmk0qg9xn5l",
      assets: [{ policyId: policy, assetName: "", quantity: "1" }],
    });
    expect(data[0]?.inlineDatum).toMatchObject({ constructor: 0 });
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({
      _asset_list: [[policy, ""]],
      _extended: true,
    });
  });

  it("asks this site's relay, and sends no cookie with the request", async () => {
    const { fetchStub, calls } = stubApi({ "GET /api/chain/tip": f.tipAnswer() });
    await tip();
    expect(fetchStub.mock.calls[0]?.[0]).toBe("/api/chain/tip");
    expect(calls[0]?.init?.credentials).toBe("omit");
    const headers = new Headers(calls[0]?.init?.headers);
    expect([...headers.keys()]).toEqual(["accept"]);
  });

  it("takes the age of a relayed answer off the time it was read", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    stubApi({ "GET /api/chain/tip": json(200, recordedTip, { age: "12" }) });
    expect((await tip()).readAt).toBe(1_800_000_000_000 - 12_000);
    vi.useRealTimers();
  });

  it("leaves out an output that Koios marks as spent", async () => {
    stubApi({ "POST /api/chain/asset_utxos": json(200, [{ ...f.titleUtxo(), is_spent: true }]) });
    expect((await assetUtxos([[f.TITLE_POLICY, f.TITLE_ID]])).data).toEqual([]);
  });

  it.each([
    ["a 429 as a rate limit", json(429, { title: "slow down" }), "rate-limited"],
    ["a 502 as unreachable", json(502, { title: "bad gateway" }), "unreachable"],
    ["a 500 as unreachable", json(500, { title: "error" }), "unreachable"],
    ["an answer that is not JSON", new Response("<html>", { status: 200 }), "bad-response"],
    ["an answer of the wrong shape", json(200, [{ tx_hash: "not hex" }]), "bad-response"],
    ["an answer that is not a list", json(200, { code: "PGRST" }), "bad-response"],
  ])("reports %s", async (_name, response, reason) => {
    stubApi({ "POST /api/chain/asset_utxos": response, "GET /api/chain/tip": response });
    expect(await failure(assetUtxos([[f.TITLE_POLICY, f.TITLE_ID]]))).toBe(reason);
  });

  it("reports a request that never got an answer as unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    );
    expect(await failure(tip())).toBe("unreachable");
  });
});

describe("reading a title", () => {
  const read = (utxos: unknown[]) => {
    const stub = stubApi(f.chainRoutes(utxos));
    return readTitle(f.TITLE_ID, undefined, f.DEPLOYED).then((result) => ({ ...result, calls: stub.calls }));
  };

  it("accepts the one output that holds the title token, and names its carrier from the registry", async () => {
    const { title, registry, source, calls } = await read([f.titleUtxo(f.STATUS.pledged), f.registryUtxo()]);
    expect(title).toMatchObject({
      state: "ok",
      carrier: { key: f.CARRIER, code: "DEMO" },
      datum: { holder: f.EXPORTER, status: { kind: "Pledged" } },
    });
    expect(registry.state).toBe("ok");
    expect(source?.blockHeight).toBe(f.BLOCK);
    // Two chain requests for a title view: the two tokens together, and the tip.
    expect(calls.map((call) => call.key).sort()).toEqual([
      "GET /api/chain/tip",
      "POST /api/chain/asset_utxos",
    ]);
  });

  it("looks the title up by its token, never by an address", async () => {
    const { calls } = await read([f.titleUtxo(), f.registryUtxo()]);
    const body = calls.find((call) => call.key.startsWith("POST"))?.init?.body as string;
    expect(JSON.parse(body)).toEqual({
      _asset_list: [
        [f.TITLE_POLICY, f.TITLE_ID],
        [f.REGISTRY_POLICY, f.REGISTRY_NAME],
      ],
      _extended: true,
    });
    expect(body).not.toContain("addr_test");
  });

  it("finds nothing when no output holds the token", async () => {
    expect((await read([f.registryUtxo()])).title).toEqual({ state: "not-found" });
  });

  it("refuses a token that is in two outputs", async () => {
    const second = { ...f.titleUtxo(), tx_hash: "ab".repeat(32) };
    expect((await read([f.titleUtxo(), second, f.registryUtxo()])).title).toEqual({
      state: "rejected",
      why: "several-outputs",
    });
  });

  it("refuses a token that is not at the title script address", async () => {
    const elsewhere = f.utxo(f.TITLE_TOKEN, f.OTHER_ADDRESS, f.titleData());
    expect((await read([elsewhere, f.registryUtxo()])).title).toEqual({
      state: "rejected",
      why: "wrong-address",
    });
  });

  it("refuses a quantity other than one", async () => {
    const two = f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.titleData(), { quantity: "2" });
    expect((await read([two, f.registryUtxo()])).title).toEqual({ state: "rejected", why: "wrong-quantity" });
  });

  it("refuses an output without an inline datum", async () => {
    const bare = f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, null);
    expect((await read([bare, f.registryUtxo()])).title).toEqual({ state: "rejected", why: "no-datum" });
  });

  it("refuses a datum that is not a title", async () => {
    const wrong = f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.registryData());
    expect((await read([wrong, f.registryUtxo()])).title).toEqual({ state: "rejected", why: "bad-datum" });
  });

  it("ignores an output at the title address that does not hold the token", async () => {
    // Anyone can send an output with a look-alike datum to the script address.
    const decoy = f.utxo(
      { policyId: "ee".repeat(28), assetName: f.TITLE_ID },
      f.TITLE_ADDRESS,
      f.titleData(),
    );
    expect((await read([decoy, f.registryUtxo()])).title).toEqual({ state: "not-found" });
  });

  it("has no carrier code when the carrier has left the registry", async () => {
    const { title, registry } = await read([f.titleUtxo(), f.registryUtxo([[f.BANK_C, "5a5a"]])]);
    expect(registry.state).toBe("ok");
    expect(title).toMatchObject({ state: "ok", carrier: null });
  });

  it("still shows the title when the registry is not at its address", async () => {
    const moved = f.utxo(f.REGISTRY_TOKEN, f.OTHER_ADDRESS, f.registryData());
    const { title, registry } = await read([f.titleUtxo(), moved]);
    expect(registry).toEqual({ state: "rejected", why: "wrong-address" });
    expect(title).toMatchObject({ state: "ok", carrier: null });
  });

  it("makes no request while the title contract is not deployed", async () => {
    const { fetchStub } = stubApi({});
    const result = await readTitle(f.TITLE_ID, undefined, f.NOTHING_DEPLOYED);
    expect(result.title).toEqual({ state: "not-deployed" });
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("will not ask the chain about something that is not a title ID", async () => {
    const { fetchStub } = stubApi({});
    await expect(readTitle("BL-2026-0412", undefined, f.DEPLOYED)).rejects.toThrow(/title ID/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("passes on a chain failure instead of guessing", async () => {
    stubApi({ "GET /api/chain/tip": f.tipAnswer(), "POST /api/chain/asset_utxos": json(429, {}) });
    expect(await failure(readTitle(f.TITLE_ID, undefined, f.DEPLOYED))).toBe("rate-limited");
  });
});

describe("reading the registry", () => {
  it("reads it by its token", async () => {
    const { calls } = stubApi(f.chainRoutes([f.registryUtxo()]));
    const { registry } = await readRegistry(undefined, f.DEPLOYED);
    expect(registry).toMatchObject({ state: "ok", datum: { threshold: 2, banks: [f.LENDER, f.BANK_C] } });
    const body = calls.find((call) => call.key.startsWith("POST"))?.init?.body as string;
    expect(JSON.parse(body)).toEqual({
      _asset_list: [[f.REGISTRY_POLICY, f.REGISTRY_NAME]],
      _extended: true,
    });
  });

  it("makes no request while the registry is not deployed", async () => {
    const { fetchStub } = stubApi({});
    expect((await readRegistry(undefined, f.NOTHING_DEPLOYED)).registry).toEqual({ state: "not-deployed" });
    expect(fetchStub).not.toHaveBeenCalled();
  });
});
