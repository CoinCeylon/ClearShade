// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { createRelay, upstreamBase } from "@/lib/chain/relay";

import * as f from "./chain-fixtures";

const UPSTREAM = "https://preprod.koios.rest/api/v1";
const SITE = "http://localhost:3000/api/chain";

type Sent = { url: string; init: RequestInit };

/** A relay whose upstream is a function in the test, with a clock the test moves. */
function relayWith(
  upstream: (sent: Sent) => Response | Promise<Response> = () => Response.json([{ block_height: 1 }]),
  limits: { perClientPerMinute?: number; upstreamPerMinute?: number } = {},
) {
  const sent: Sent[] = [];
  const clock = { now: 1_800_000_000_000 };
  const relay = createRelay({
    upstream: UPSTREAM,
    now: () => clock.now,
    fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const call = { url, init: init ?? {} };
      sent.push(call);
      return Promise.resolve(upstream(call));
    }),
    ...limits,
  });
  return { relay, sent, clock };
}

const get = (headers: Record<string, string> = {}) => new Request(`${SITE}/tip`, { headers });
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`${SITE}/asset_utxos`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const assets = (...list: [string, string][]) => ({ _asset_list: list, _extended: true });
const titleQuery = assets([f.TITLE_POLICY, f.TITLE_ID]);

describe("the chain relay", () => {
  it("forwards the tip to the one fixed Koios address", async () => {
    const { relay, sent } = relayWith();
    const response = await relay.handle(get(), "tip");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ block_height: 1 }]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`${UPSTREAM}/tip`);
    expect(sent[0]?.init.method).toBe("GET");
  });

  it.each([
    "address_info",
    "submittx",
    "tip/../submittx",
    "",
    "TIP",
    "https://evil.example/tip",
    "constructor",
    "__proto__",
  ])("answers 404 for %j and asks Koios nothing", async (endpoint) => {
    const { relay, sent } = relayWith();
    const response = await relay.handle(get(), endpoint);
    expect(response.status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("forwards a token's transactions, asking for its whole history", async () => {
    const { relay, sent } = relayWith();
    const url = `${SITE}/asset_txs?_asset_policy=${f.TITLE_POLICY.toUpperCase()}&_asset_name=${f.TITLE_ID}`;
    const response = await relay.handle(new Request(url), "asset_txs");
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(
      `${UPSTREAM}/asset_txs?_asset_policy=${f.TITLE_POLICY}&_asset_name=${f.TITLE_ID}&_history=true`,
    );
    expect(sent[0]?.init.method).toBe("GET");
    expect(sent[0]?.init.body).toBeUndefined();
  });

  it.each([
    ["no token", ""],
    ["no asset name", `?_asset_policy=${f.TITLE_POLICY}`],
    ["a policy ID that is not hex", `?_asset_policy=${"zz".repeat(28)}&_asset_name=${f.TITLE_ID}`],
    ["an asset name that is too long", `?_asset_policy=${f.TITLE_POLICY}&_asset_name=${"ab".repeat(33)}`],
    ["an extra filter", `?_asset_policy=${f.TITLE_POLICY}&_asset_name=${f.TITLE_ID}&limit=100000`],
    [
      "a second policy ID",
      `?_asset_policy=${f.TITLE_POLICY}&_asset_policy=${f.REGISTRY_POLICY}&_asset_name=${f.TITLE_ID}`,
    ],
    ["an injected parameter", `?_asset_policy=${f.TITLE_POLICY}%26select%3D*&_asset_name=${f.TITLE_ID}`],
  ])("refuses an asset_txs query with %s and asks Koios nothing", async (_name, query) => {
    const { relay, sent } = relayWith();
    const response = await relay.handle(new Request(`${SITE}/asset_txs${query}`), "asset_txs");
    expect(response.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  const txInfo = (body: unknown) =>
    new Request(`${SITE}/tx_info`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("forwards tx_info for the transactions asked about, choosing itself what is read of each", async () => {
    const { relay, sent } = relayWith();
    const hashes = [f.txHashOf(2).toUpperCase(), f.txHashOf(1), f.txHashOf(2)];
    const response = await relay.handle(txInfo({ _tx_hashes: hashes }), "tx_info");
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(
      `${UPSTREAM}/tx_info?select=tx_hash,block_height,tx_timestamp,tx_block_index,inputs,outputs,assets_minted`,
    );
    expect(sent[0]?.init.method).toBe("POST");
    // One spelling, one order, each hash once: equal questions share one cached answer.
    expect(JSON.parse(sent[0]?.init.body as string)).toEqual({
      _tx_hashes: [f.txHashOf(1), f.txHashOf(2)],
      _inputs: true,
      _assets: true,
      _scripts: true,
    });
  });

  it.each<[string, unknown]>([
    ["no hashes", { _tx_hashes: [] }],
    ["more than ten hashes", { _tx_hashes: Array.from({ length: 11 }, (_, n) => f.txHashOf(n + 1)) }],
    ["a hash that is not 64 hex characters", { _tx_hashes: ["abc"] }],
    ["a flag of the caller's choosing", { _tx_hashes: [f.txHashOf(1)], _bytecode: true }],
    ["no list at all", { hashes: [f.txHashOf(1)] }],
  ])("refuses a tx_info body with %s and asks Koios nothing", async (_name, body) => {
    const { relay, sent } = relayWith();
    const response = await relay.handle(txInfo(body), "tx_info");
    expect(response.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("allows GET on tip and asset_txs, and POST on asset_utxos and tx_info, only", async () => {
    const { relay, sent } = relayWith();
    const wrongTxs = await relay.handle(
      new Request(`${SITE}/asset_txs`, { method: "POST", body: "{}" }),
      "asset_txs",
    );
    const wrongInfo = await relay.handle(new Request(`${SITE}/tx_info`), "tx_info");
    expect([wrongTxs.status, wrongTxs.headers.get("allow")]).toEqual([405, "GET"]);
    expect([wrongInfo.status, wrongInfo.headers.get("allow")]).toEqual([405, "POST"]);
    expect(sent).toHaveLength(0);
  });

  it("allows GET on tip and POST on asset_utxos only", async () => {
    const { relay, sent } = relayWith();
    const wrongTip = await relay.handle(new Request(`${SITE}/tip`, { method: "POST", body: "{}" }), "tip");
    const wrongUtxos = await relay.handle(new Request(`${SITE}/asset_utxos`), "asset_utxos");
    expect([wrongTip.status, wrongTip.headers.get("allow")]).toEqual([405, "GET"]);
    expect([wrongUtxos.status, wrongUtxos.headers.get("allow")]).toEqual([405, "POST"]);
    expect(sent).toHaveLength(0);
  });

  it("sends none of the caller's headers to Koios", async () => {
    const { relay, sent } = relayWith();
    const secrets = {
      cookie: "clearshade_session=s3cret",
      authorization: "Bearer s3cret",
      "x-csrf-token": "s3cret",
      "x-forwarded-for": "203.0.113.9",
      "user-agent": "a browser",
      referer: "http://localhost:3000/verify/abc",
      origin: "http://localhost:3000",
    };
    await relay.handle(get(secrets), "tip");
    await relay.handle(post(titleQuery, secrets), "asset_utxos");

    expect(sent).toHaveLength(2);
    expect(Object.keys(sent[0]?.init.headers ?? {})).toEqual(["accept"]);
    expect(Object.keys(sent[1]?.init.headers ?? {}).sort()).toEqual(["accept", "content-type"]);
    expect(JSON.stringify(sent)).not.toContain("s3cret");
    expect(sent.every((call) => call.init.credentials === "omit" && call.init.redirect === "error")).toBe(
      true,
    );
  });

  it("sends the configured Koios token upstream, and not the caller's", async () => {
    const sent: Sent[] = [];
    const relay = createRelay({
      upstream: UPSTREAM,
      koiosToken: "koios-token",
      fetch: vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        sent.push({ url, init: init ?? {} });
        return Promise.resolve(Response.json([{ block_height: 1 }]));
      }),
    });
    await relay.handle(get({ authorization: "Bearer s3cret" }), "tip");
    expect(sent[0]?.init.headers).toMatchObject({
      accept: "application/json",
      authorization: "Bearer koios-token",
    });
    expect(JSON.stringify(sent)).not.toContain("s3cret");
  });

  it("returns none of Koios's headers to the caller", async () => {
    const { relay } = relayWith(
      () =>
        new Response("[]", {
          headers: {
            "set-cookie": "tracker=1",
            "access-control-allow-origin": "*",
            "x-koios-internal": "abc",
            "content-type": "text/html",
          },
        }),
    );
    const response = await relay.handle(get(), "tip");
    expect([...response.headers.keys()].sort()).toEqual([
      "age",
      "cache-control",
      "content-type",
      "x-content-type-options",
    ]);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("public, max-age=20");
  });

  it("rebuilds the body from the validated values", async () => {
    const { relay, sent } = relayWith();
    const upper = assets(
      [f.TITLE_POLICY.toUpperCase(), f.TITLE_ID.toUpperCase()],
      [f.REGISTRY_POLICY, f.REGISTRY_NAME],
    );
    const response = await relay.handle(post(upper), "asset_utxos");
    expect(response.status).toBe(200);
    expect(sent[0]?.url).toBe(`${UPSTREAM}/asset_utxos`);
    expect(sent[0]?.init.body).toBe(
      JSON.stringify(assets([f.TITLE_POLICY, f.TITLE_ID], [f.REGISTRY_POLICY, f.REGISTRY_NAME])),
    );
  });

  it.each<[string, unknown]>([
    ["no token", assets()],
    ["three tokens", assets([f.TITLE_POLICY, "01"], [f.TITLE_POLICY, "02"], [f.TITLE_POLICY, "03"])],
    ["a policy ID that is too short", assets(["abcd", ""])],
    ["a policy ID that is not hex", assets(["z".repeat(56), ""])],
    ["an asset name that is too long", assets([f.TITLE_POLICY, "00".repeat(33)])],
    ["a filter smuggled in with the name", assets([f.TITLE_POLICY, "00&select=*"])],
    ["an extra key", { ...titleQuery, _address: "addr_test1…" }],
    ["an address list", { _addresses: ["addr_test1…"] }],
    ["_extended set to something else", { _asset_list: [[f.TITLE_POLICY, ""]], _extended: "yes" }],
    ["a token that is not a pair", { _asset_list: [[f.TITLE_POLICY]] }],
    ["a list in place of the object", [[f.TITLE_POLICY, ""]]],
    ["text that is not JSON", "not json"],
  ])("answers 400 for %s and asks Koios nothing", async (_name, body) => {
    const { relay, sent } = relayWith();
    const response = await relay.handle(post(body), "asset_utxos");
    expect(response.status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("refuses a body that is not declared as JSON, or is too large", async () => {
    const { relay, sent } = relayWith();
    const form = await relay.handle(post(titleQuery, { "content-type": "text/plain" }), "asset_utxos");
    const large = await relay.handle(post({ ...titleQuery, padding: "x".repeat(2000) }), "asset_utxos");
    expect([form.status, large.status]).toEqual([415, 413]);
    expect(sent).toHaveLength(0);
  });

  it("keeps an answer for 20 seconds and says how old it is", async () => {
    const { relay, sent, clock } = relayWith();
    await relay.handle(get(), "tip");
    clock.now += 12_000;
    const second = await relay.handle(get(), "tip");
    expect(sent).toHaveLength(1);
    expect(second.headers.get("age")).toBe("12");

    clock.now += 8_000;
    const third = await relay.handle(get(), "tip");
    expect(sent).toHaveLength(2);
    expect(third.headers.get("age")).toBe("0");
  });

  it("keeps a separate answer for each question", async () => {
    const { relay, sent } = relayWith();
    await relay.handle(post(titleQuery), "asset_utxos");
    await relay.handle(post(assets([f.TITLE_POLICY, f.TITLE_ID.replace(/7$/, "8")])), "asset_utxos");
    await relay.handle(post(titleQuery), "asset_utxos");
    expect(sent).toHaveLength(2);
  });

  it("sends one request upstream for callers who ask the same thing at once", async () => {
    const { relay, sent } = relayWith();
    const responses = await Promise.all([relay.handle(get(), "tip"), relay.handle(get(), "tip")]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(sent).toHaveLength(1);
  });

  it("limits how often one address may ask, without limiting the others", async () => {
    const { relay, clock } = relayWith(undefined, { perClientPerMinute: 3 });
    const from = (ip: string) => relay.handle(get({ "x-forwarded-for": `${ip}, 10.0.0.1` }), "tip");
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await from("203.0.113.9")).status);
    expect(statuses).toEqual([200, 200, 200, 429]);
    const refused = await from("203.0.113.9");
    expect(refused.headers.get("retry-after")).toBe("60");
    expect((await from("198.51.100.7")).status).toBe(200);

    clock.now += 60_000;
    expect((await from("203.0.113.9")).status).toBe(200);
  });

  it("limits what the relay as a whole sends to Koios, whatever the caller claims to be", async () => {
    const { relay, sent } = relayWith(undefined, { upstreamPerMinute: 2 });
    const ask = (i: number) =>
      relay.handle(
        post(assets([f.TITLE_POLICY, i.toString(16).padStart(64, "0")]), {
          "x-forwarded-for": `198.51.100.${i}`,
        }),
        "asset_utxos",
      );
    expect([(await ask(1)).status, (await ask(2)).status, (await ask(3)).status]).toEqual([200, 200, 429]);
    expect(sent).toHaveLength(2);
  });

  it("passes on Koios's rate limit as 429 and its failures as 502, and keeps neither", async () => {
    let status = 429;
    const { relay, sent } = relayWith(() =>
      status === 200
        ? Response.json([])
        : new Response("<html>upstream detail</html>", { status, headers: { "retry-after": "7" } }),
    );
    const limited = await relay.handle(get(), "tip");
    expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "7"]);
    status = 503;
    const failed = await relay.handle(get(), "tip");
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("upstream detail");
    expect(failed.headers.get("cache-control")).toBe("no-store");
    status = 200;
    expect((await relay.handle(get(), "tip")).status).toBe(200);
    expect(sent).toHaveLength(3);
  });

  it("answers 502 when Koios cannot be reached, sends something that is not a list, or sends too much", async () => {
    const unreachable = relayWith(() => Promise.reject(new TypeError("fetch failed")));
    const notJson = relayWith(() => new Response("<html>"));
    const notList = relayWith(() => Response.json({ code: "PGRST102" }));
    const huge = relayWith(() => new Response(`["${"x".repeat(1024 * 1024)}"]`));
    for (const { relay } of [unreachable, notJson, notList, huge])
      expect((await relay.handle(get(), "tip")).status).toBe(502);
  });
});

describe("upstreamBase", () => {
  it("defaults to Koios for Preprod", () => {
    expect(upstreamBase({})).toBe(UPSTREAM);
    expect(upstreamBase({ KOIOS_URL: "" })).toBe(UPSTREAM);
  });

  it("takes a configured address without its trailing slash", () => {
    expect(upstreamBase({ KOIOS_URL: "https://preview.koios.rest/api/v1/" })).toBe(
      "https://preview.koios.rest/api/v1",
    );
    expect(upstreamBase({ KOIOS_URL: "http://127.0.0.1:8050/api/v1" })).toBe("http://127.0.0.1:8050/api/v1");
  });

  it.each([
    ["mainnet", "https://api.koios.rest/api/v1"],
    ["plain http to another host", "http://preprod.koios.rest/api/v1"],
    ["an address carrying a password", "https://user:s3cret@preprod.koios.rest/api/v1"],
    ["an address carrying a query", "https://preprod.koios.rest/api/v1?token=s3cret"],
    ["something that is not an address", "s3cret"],
  ])("refuses %s, naming the variable and not its value", (_name, value) => {
    const attempt = () => upstreamBase({ KOIOS_URL: value });
    expect(attempt).toThrow(/KOIOS_URL/);
    expect(attempt).not.toThrow(/s3cret/);
  });
});
