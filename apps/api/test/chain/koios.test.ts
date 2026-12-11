import { readFileSync } from "node:fs";

import {
  decodeRegistryDatum,
  decodeTitleDatum,
  fromCbor,
  REGISTRY_ASSET_NAME,
} from "@clearshade/cardano/codecs";
import { describe, expect, it } from "vitest";

import { custodyChainReader } from "../../src/chain/custody-reader.js";
import { koiosChainReader, type Fetch } from "../../src/chain/koios.js";
import { ChainReadError, quantityOf, type ChainReader } from "../../src/chain/reader.js";

/*
 * The answers here are HAND-WRITTEN in the shape of Koios's published interface (see
 * koios-hand-written/README.md). Koios sent none of them, and no test opens a connection: `fetch`
 * is a function of this file.
 */
const handWritten = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./koios-hand-written/${name}.json`, import.meta.url), "utf8")) as unknown;

const BASE = "https://koios.invalid/api/v1";
const REGISTRY_POLICY = "baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd";
const ADDRESS = "addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g";
const TITLE_POLICY = "1e".repeat(28);
const TITLE = "a1".repeat(32);
const TX = "33".repeat(32);

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };
type Answer = { status?: number; json?: unknown; text?: string; retryAfter?: string } | "no-answer";

/** A `fetch` that answers from a list, in order, and records what it was asked. */
function fakeFetch(answers: Answer[]) {
  const calls: Call[] = [];
  const pauses: number[] = [];
  const fetch: Fetch = (url, init) => {
    calls.push({
      method: init.method,
      url,
      headers: init.headers,
      body: init.body === undefined ? undefined : (JSON.parse(init.body) as unknown),
    });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`the test gave no answer for ${url}`);
    if (answer === "no-answer") return Promise.reject(new Error("socket hang up"));
    return Promise.resolve({
      status: answer.status ?? 200,
      headers: { get: (name: string) => (name === "retry-after" ? (answer.retryAfter ?? null) : null) },
      text: () => Promise.resolve(answer.text ?? JSON.stringify(answer.json)),
    });
  };
  const reader = koiosChainReader({
    baseUrl: `${BASE}/`,
    fetch,
    sleep: (ms) => {
      pauses.push(ms);
      return Promise.resolve();
    },
  });
  return { reader, calls, pauses, fetch };
}

describe("the Koios reader, against hand-written answers", () => {
  it("reads the tip", async () => {
    const { reader, calls } = fakeFetch([{ json: handWritten("tip") }]);
    expect(await reader.tip()).toEqual({ hash: "f0".repeat(32), height: 4_000_100, slot: 108_000_123 });
    expect(calls).toMatchObject([{ method: "GET", url: `${BASE}/tip` }]);
  });

  it("reads a policy's assets with their supply, a burned one as zero", async () => {
    const { reader, calls } = fakeFetch([{ json: handWritten("policy_asset_list") }]);
    expect(await reader.policyAssets(TITLE_POLICY)).toEqual([
      { assetName: TITLE, quantity: 1n },
      { assetName: "b2".repeat(32), quantity: 0n },
    ]);
    expect(calls[0]?.url).toBe(`${BASE}/policy_asset_list?_asset_policy=${TITLE_POLICY}&offset=0&limit=1000`);
  });

  it("reads the unspent outputs at an address, with tokens and the inline datum's bytes", async () => {
    const { reader, calls } = fakeFetch([{ json: handWritten("address_utxos") }]);
    const utxos = await reader.scriptUtxos(ADDRESS);
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: `${BASE}/address_utxos?offset=0&limit=1000`,
      body: { _addresses: [ADDRESS], _extended: true },
    });
    expect(utxos).toHaveLength(2);
    const [registry, plain] = utxos;
    expect(registry).toMatchObject({
      txHash: "11".repeat(32),
      outputIndex: 0,
      address: ADDRESS,
      lovelace: 2_000_000n,
    });
    expect(quantityOf(registry!, REGISTRY_POLICY, REGISTRY_ASSET_NAME)).toBe(1n);
    // The bytes are the datum: the codec of @clearshade/cardano reads them, not Koios's own rendering.
    expect(decodeRegistryDatum(fromCbor(registry?.inlineDatum ?? ""))).toEqual({
      version: 1,
      carriers: [{ keyHash: "0c".repeat(28), code: "DEMO" }],
      banks: ["ba".repeat(28)],
      admins: ["ad".repeat(28)],
      threshold: 1,
    });
    expect(plain).toMatchObject({ outputIndex: 3, assets: [], inlineDatum: null, lovelace: 5_000_000n });
  });

  it("leaves out an output Koios marks as spent, and refuses one at another address", async () => {
    const rows = handWritten("address_utxos") as Record<string, unknown>[];
    const spent = fakeFetch([{ json: [{ ...rows[0], is_spent: true }, rows[1]] }]);
    expect((await spent.reader.scriptUtxos(ADDRESS)).map((utxo) => utxo.outputIndex)).toEqual([3]);
    const elsewhere = fakeFetch([{ json: [{ ...rows[0], address: `${ADDRESS}x` }] }]);
    await expect(elsewhere.reader.scriptUtxos(ADDRESS)).rejects.toBeInstanceOf(ChainReadError);
  });

  it("reads an asset's transactions, oldest block first", async () => {
    const { reader, calls } = fakeFetch([{ json: handWritten("asset_txs") }]);
    expect(await reader.assetTxs(TITLE_POLICY, TITLE)).toEqual([
      { txHash: TX, blockHeight: 4_000_050 },
      { txHash: "44".repeat(32), blockHeight: 4_000_080 },
    ]);
    expect(calls[0]?.url).toBe(
      `${BASE}/asset_txs?_asset_policy=${TITLE_POLICY}&_asset_name=${TITLE}&_history=true&offset=0&limit=1000`,
    );
  });

  it("reads a transaction with its block and outputs, and its outputs alone", async () => {
    const { reader, calls } = fakeFetch([{ json: handWritten("tx_info") }, { json: handWritten("tx_info") }]);
    const tx = await reader.tx(TX);
    expect(tx).toMatchObject({
      hash: TX,
      blockHash: "b0".repeat(32),
      blockHeight: 4_000_050,
      slot: 107_999_073,
      txIndex: 2,
      blockTime: new Date(1_796_897_000_000),
    });
    expect(calls[0]).toMatchObject({
      method: "POST",
      url: `${BASE}/tx_info`,
      // Without `_bytecode` Koios sends an inline datum without its bytes.
      body: { _tx_hashes: [TX], _assets: true, _bytecode: true },
    });
    const [title, change] = tx?.outputs ?? [];
    expect(title).toMatchObject({ txHash: TX, outputIndex: 0, address: ADDRESS, lovelace: 2_000_000n });
    expect(quantityOf(title!, TITLE_POLICY, TITLE)).toBe(1n);
    expect(decodeTitleDatum(fromCbor(title?.inlineDatum ?? ""))).toMatchObject({
      version: 1n,
      holder: "0e".repeat(28),
      status: { kind: "Active" },
    });
    expect(change).toMatchObject({ outputIndex: 1, assets: [], inlineDatum: null });
    expect(await reader.txUtxos(TX)).toEqual(tx?.outputs);
  });

  it("answers null for a transaction the chain does not have: Koios sends an empty list", async () => {
    const { reader } = fakeFetch([{ json: [] }, { json: [] }]);
    expect(await reader.tx(TX)).toBeNull();
    expect(await reader.txUtxos(TX)).toBeNull();
  });

  it("refuses an answer about another transaction", async () => {
    const other = fakeFetch([{ json: handWritten("tx_info") }]);
    await expect(other.reader.tx("44".repeat(32))).rejects.toThrow(/not about the transaction/);
  });

  it("reads a long list page by page", async () => {
    const row = (n: number) => ({ tx_hash: n.toString(16).padStart(64, "0"), block_height: n });
    const first = Array.from({ length: 1000 }, (_unused, index) => row(index + 1));
    const { reader, calls } = fakeFetch([{ json: first }, { json: [row(1001), row(1002)] }]);
    expect(await reader.assetTxs(TITLE_POLICY, TITLE)).toHaveLength(1002);
    expect(calls.map((call) => /offset=(\d+)/.exec(call.url)?.[1])).toEqual(["0", "1000"]);
  });

  it("tries again after 429, 5xx and no answer, with a growing pause, then gives up", async () => {
    const recovered = fakeFetch([
      { status: 429, text: "slow down" },
      { status: 503, text: "busy" },
      "no-answer",
      { json: handWritten("tip") },
    ]);
    expect((await recovered.reader.tip()).height).toBe(4_000_100);
    expect(recovered.calls).toHaveLength(4);
    expect(recovered.pauses).toEqual([500, 1000, 2000]);

    const asked = fakeFetch([{ status: 429, text: "", retryAfter: "7" }, { json: handWritten("tip") }]);
    await asked.reader.tip();
    expect(asked.pauses).toEqual([7000]);

    const never = fakeFetch([{ status: 500 }, { status: 502 }, { status: 503 }, { status: 504 }]);
    await expect(never.reader.tip()).rejects.toMatchObject({ name: "ChainReadError", status: 504 });
    expect(never.calls).toHaveLength(4);
    const silent = fakeFetch(["no-answer", "no-answer", "no-answer", "no-answer"]);
    await expect(silent.reader.tip()).rejects.toThrow(/no answer after 4 tries/);
  });

  it("does not try again after any other status, and says nothing of the answer's text", async () => {
    for (const status of [400, 401, 403, 404]) {
      const { reader, calls } = fakeFetch([{ status, text: "a message with RECOGNISABLE-TEXT" }]);
      const error = await reader.tip().then(
        () => undefined,
        (reason: unknown) => reason as ChainReadError,
      );
      expect(error).toBeInstanceOf(ChainReadError);
      expect(error?.status).toBe(status);
      expect(error?.message).not.toContain("RECOGNISABLE");
      expect(calls).toHaveLength(1);
    }
  });

  it("refuses an answer that is not in the expected form, and takes nothing from it", async () => {
    const tip = (handWritten("tip") as Record<string, unknown>[])[0] ?? {};
    const tx = (handWritten("tx_info") as Record<string, unknown>[])[0] ?? {};
    const firstOutput = (tx.outputs as Record<string, unknown>[] | undefined)?.[0] ?? {};
    const bad: [keyof ChainReader, unknown][] = [
      ["tip", []],
      ["tip", {}],
      ["tip", [{ ...tip, hash: "F0".repeat(32) }]],
      ["tip", [{ ...tip, block_height: "4000100" }]],
      ["tip", [{ ...tip, abs_slot: -1 }]],
      ["tip", [tip, tip]],
      ["tx", [{ ...tx, block_hash: null }]],
      ["tx", [{ ...tx, outputs: [{ tx_hash: TX, tx_index: 0, value: "2e6" }] }]],
      ["tx", [{ ...tx, outputs: undefined }]],
      // What Koios sends for a datum whose bytes were not asked for. It is never read as "no datum".
      ["tx", [{ ...tx, outputs: [{ ...firstOutput, inline_datum: { bytes: null, value: {} } }] }]],
    ];
    for (const [method, json] of bad) {
      const { reader } = fakeFetch([{ json }]);
      const call = method === "tip" ? reader.tip() : reader.tx(TX);
      await expect(call, JSON.stringify(json).slice(0, 60)).rejects.toThrow(/not in the expected form/);
    }
    const notJson = fakeFetch([{ text: "<html>" }]);
    await expect(notJson.reader.tip()).rejects.toThrow(/not JSON/);
  });

  it("refuses to ask about something that is not a hash, a policy or a test address", async () => {
    const { reader, calls } = fakeFetch([]);
    await expect(reader.tx("abc")).rejects.toBeInstanceOf(ChainReadError);
    await expect(reader.policyAssets("zz")).rejects.toBeInstanceOf(ChainReadError);
    await expect(reader.assetTxs(TITLE_POLICY, "../tip")).rejects.toBeInstanceOf(ChainReadError);
    await expect(reader.scriptUtxos("addr1qxmainnet")).rejects.toBeInstanceOf(ChainReadError);
    expect(calls).toEqual([]);
  });

  it("sends the token as a bearer token when there is one, and never in an error", async () => {
    const calls: Record<string, string>[] = [];
    const fetch: Fetch = (_url, init) => {
      calls.push(init.headers);
      return Promise.resolve({ status: 401, headers: { get: () => null }, text: () => Promise.resolve("") });
    };
    const reader = koiosChainReader({ baseUrl: BASE, fetch, token: "a-token-that-is-not-real" });
    const error = await reader.tip().catch((reason: unknown) => reason as Error);
    expect(calls[0]?.authorization).toBe("Bearer a-token-that-is-not-real");
    expect(String((error as Error).message)).not.toContain("a-token");
    const without = fakeFetch([{ json: handWritten("tip") }]);
    await without.reader.tip();
    expect(without.calls[0]?.headers.authorization).toBeUndefined();
  });
});

describe("custody's reads, from the same reader", () => {
  it("gives what an output reference holds, with the address as bytes, or null", async () => {
    const { reader } = fakeFetch([
      { json: handWritten("tx_info") },
      { json: handWritten("tx_info") },
      { json: [] },
    ]);
    const chain = custodyChainReader(reader, TITLE_POLICY);
    const found = await chain.output({ txHash: TX, outputIndex: 0 });
    expect(found).toMatchObject({
      lovelace: 2_000_000n,
      assets: [{ policyId: TITLE_POLICY, assetName: TITLE, quantity: 1n }],
    });
    // An enterprise script address on a test network: header byte 0x70, then the script hash.
    expect(found?.address).toBe(`70${REGISTRY_POLICY}`);
    expect(found?.inlineDatum).toMatch(/^d8799f01/);
    expect(await chain.output({ txHash: TX, outputIndex: 9 })).toBeNull();
    expect(await chain.output({ txHash: TX, outputIndex: 0 })).toBeNull();
  });

  it("finds a title by its token, in the latest transaction that touched it", async () => {
    const single = fakeFetch([
      { json: [(handWritten("asset_txs") as unknown[])[1]] },
      { json: handWritten("tx_info") },
    ]);
    const chain = custodyChainReader(single.reader, TITLE_POLICY);
    expect(await chain.titleUtxo(TITLE)).toMatchObject({
      ref: { txHash: TX, outputIndex: 0 },
      address: `70${REGISTRY_POLICY}`,
    });
    // It asked about the token, not about an address.
    expect(single.calls.map((call) => call.url.split("?")[0])).toEqual([
      `${BASE}/asset_txs`,
      `${BASE}/tx_info`,
    ]);
  });

  it("answers null for a token that was never minted, was burned, or whose transaction is gone", async () => {
    const never = fakeFetch([{ json: [] }]);
    expect(await custodyChainReader(never.reader, TITLE_POLICY).titleUtxo(TITLE)).toBeNull();
    // The latest transaction has no output that holds the token: it was burned there.
    const tx = (handWritten("tx_info") as { outputs: unknown[] }[])[0];
    const burned = fakeFetch([
      { json: [(handWritten("asset_txs") as unknown[])[1]] },
      { json: [{ ...tx, outputs: [tx?.outputs[1]] }] },
    ]);
    expect(await custodyChainReader(burned.reader, TITLE_POLICY).titleUtxo(TITLE)).toBeNull();
    const gone = fakeFetch([{ json: [(handWritten("asset_txs") as unknown[])[1]] }, { json: [] }]);
    expect(await custodyChainReader(gone.reader, TITLE_POLICY).titleUtxo(TITLE)).toBeNull();
  });
});
