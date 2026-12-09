// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  deriveEvent,
  EVENT_LABEL,
  readEvents,
  readHistoryIndex,
  type TitleEventKind,
} from "@/lib/chain/history";
import { assetTxs, ChainError, txInfo, type TxInfo } from "@/lib/chain/koios";

import * as f from "./chain-fixtures";
import recordedAssetTxs from "./fixtures/koios-asset-txs.json";
import recordedTxInfo from "./fixtures/koios-tx-info.json";
import { json, stubApi } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const TOKEN = { policyId: f.TITLE_POLICY, assetName: f.TITLE_ID, address: f.TITLE_ADDRESS };

/** Runs one transaction, in Koios's shape, through the same reader the page uses. */
async function read(row: unknown): Promise<TxInfo> {
  stubApi({ "POST /api/chain/tx_info": json(200, [row]) });
  const [tx] = (await txInfo([f.txHashOf(9)])).data;
  if (!tx) throw new Error("no transaction came back");
  return tx;
}

const eventOf = async (parts: Parameters<typeof f.txInfoRow>[1]) =>
  deriveEvent(await read(f.txInfoRow(9, parts)), TOKEN);

const title = f.titleOutput;
const S = f.STATUS;

describe("events worked out from the datum before and after a transaction", () => {
  // The table in issue #48, row by row.
  it.each<[string, TitleEventKind, Parameters<typeof f.txInfoRow>[1], string | null]>([
    ["a mint to an active title", "issued", { outputs: [title()], minted: f.titleMint("1") }, f.EXPORTER],
    [
      "active to active with a new holder",
      "transferred",
      { inputs: [title()], outputs: [title(S.active, f.IMPORTER)] },
      f.IMPORTER,
    ],
    ["active to pledged", "pledged", { inputs: [title()], outputs: [title(S.pledged)] }, f.EXPORTER],
    [
      "pledged to active with the same holder",
      "pledge-released",
      { inputs: [title(S.pledged)], outputs: [title()] },
      f.EXPORTER,
    ],
    [
      "pledged to active with a new holder",
      "enforced",
      { inputs: [title(S.pledged)], outputs: [title(S.active, f.LENDER)] },
      f.LENDER,
    ],
    ["active to listed", "listed", { inputs: [title()], outputs: [title(S.listedSwap)] }, f.EXPORTER],
    [
      "pledged to listed",
      "listed",
      { inputs: [title(S.pledged)], outputs: [title(S.listedPledgedBank)] },
      f.EXPORTER,
    ],
    [
      "listed back to active with the same holder",
      "listing-cancelled",
      { inputs: [title(S.listedSwap)], outputs: [title()] },
      f.EXPORTER,
    ],
    [
      "listed back to pledged with the same holder",
      "listing-cancelled",
      { inputs: [title(S.listedPledgedSwap)], outputs: [title(S.pledged)] },
      f.EXPORTER,
    ],
    [
      "an atomic-swap listing to active with the buyer as holder",
      "sold-atomic-swap",
      { inputs: [title(S.listedPledgedSwap)], outputs: [title(S.active, f.IMPORTER)] },
      f.IMPORTER,
    ],
    [
      "a bank-confirmed listing to active with the buyer as holder",
      "sold-bank-confirmed",
      { inputs: [title(S.listedBank)], outputs: [title(S.active, f.IMPORTER)] },
      f.IMPORTER,
    ],
    [
      "a burn of an active title",
      "surrendered",
      { inputs: [title(S.active, f.IMPORTER)], outputs: [f.plainOutput()], minted: f.titleMint("-1") },
      null,
    ],
  ])("reads %s as %s", async (_name, kind, parts, holderAfter) => {
    const event = await eventOf(parts);
    expect(event.kind).toBe(kind);
    expect(event.holderAfter).toBe(holderAfter);
    expect(event.txHash).toBe(f.txHashOf(9));
    expect(event.time).toBe((1796800000 + 9 * 600) * 1000);
  });

  it.each<[string, Parameters<typeof f.txInfoRow>[1]]>([
    ["nothing changing", { inputs: [title()], outputs: [title()] }],
    ["a pledge swapped for another", { inputs: [title(S.pledged)], outputs: [title(S.pledged)] }],
    ["a listing rewritten", { inputs: [title(S.listedSwap)], outputs: [title(S.listedBank)] }],
    [
      "a sale to someone who is not the listed buyer",
      { inputs: [title(S.listedSwap)], outputs: [title(S.active, f.LENDER)] },
    ],
    [
      "a sale that leaves the title pledged",
      { inputs: [title(S.listedPledgedSwap)], outputs: [title(S.pledged, f.IMPORTER)] },
    ],
    ["a mint to a title that is already pledged", { outputs: [title(S.pledged)], minted: f.titleMint("1") }],
    ["a mint of two", { outputs: [title()], minted: f.titleMint("2") }],
    [
      "a mint when the title already existed",
      { inputs: [title()], outputs: [title()], minted: f.titleMint("1") },
    ],
    [
      "a burn of a pledged title",
      { inputs: [title(S.pledged)], outputs: [f.plainOutput()], minted: f.titleMint("-1") },
    ],
    ["the token leaving with no burn", { inputs: [title()], outputs: [f.plainOutput()] }],
    [
      "the token moving outside the title contract",
      { inputs: [title()], outputs: [f.txOutput(f.TITLE_TOKEN, f.OTHER_ADDRESS, f.titleData())] },
    ],
    [
      "the token arriving with no datum",
      { inputs: [title()], outputs: [f.txOutput(f.TITLE_TOKEN, f.TITLE_ADDRESS, null)] },
    ],
    [
      "the token arriving with a datum that is not a title",
      { inputs: [title()], outputs: [f.txOutput(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.registryData())] },
    ],
    ["the token in two outputs", { inputs: [title()], outputs: [title(), { ...title(), tx_index: 1 }] }],
  ])("shows %s as an unrecognised change, not as something it knows", async (_name, parts) => {
    expect((await eventOf(parts)).kind).toBe("unrecognised");
  });

  it("does not take a datum from an output that does not hold the token", async () => {
    // Anyone can leave an output with a title-shaped datum at the contract address.
    const decoy = f.txOutput(null, f.TITLE_ADDRESS, f.titleData(S.active, f.CARRIER, f.LENDER), {
      txIndex: 2,
    });
    const event = await eventOf({ inputs: [title()], outputs: [title(S.active, f.IMPORTER), decoy] });
    expect(event.kind).toBe("transferred");
    expect(event.holderAfter).toBe(f.IMPORTER);
  });

  it("ignores other tokens minted in the same transaction", async () => {
    const other = [{ ...f.titleMint("1")[0], asset_name: "ab".repeat(32) }];
    const event = await eventOf({ inputs: [title()], outputs: [title(S.pledged)], minted: other });
    expect(event.kind).toBe("pledged");
  });

  it("has a name for every event", () => {
    expect(EVENT_LABEL).toMatchObject({
      issued: "Issued",
      transferred: "Transferred",
      pledged: "Pledged",
      listed: "Listed",
      "listing-cancelled": "Listing cancelled",
      "sold-atomic-swap": "Sold (atomic swap)",
      "sold-bank-confirmed": "Sold (bank-confirmed release)",
      "pledge-released": "Pledge released",
      enforced: "Enforced",
      surrendered: "Surrendered",
      unrecognised: "Unrecognised change",
    });
  });
});

describe("reading a history through the relay", () => {
  const life = [...f.DEMO_LIFE, f.SURRENDER];

  it("lists the title's transactions newest first, in one request", async () => {
    const { calls, fetchStub } = stubApi(f.chainRoutes([], life));
    const index = await readHistoryIndex(f.TITLE_ID, undefined, f.DEPLOYED);
    expect(index).toMatchObject({ state: "ok" });
    if (index.state !== "ok") return;
    expect(index.txs.map((tx) => tx.txHash)).toEqual([5, 4, 3, 2, 1].map(f.txHashOf));
    expect(calls.map((call) => call.key)).toEqual(["GET /api/chain/asset_txs"]);
    // The request names the token and nothing else, and carries no cookie.
    const [asked] = fetchStub.mock.calls[0] ?? [];
    const url = new URL(typeof asked === "string" ? asked : "", "http://localhost");
    expect(url.pathname).toBe("/api/chain/asset_txs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      _asset_policy: f.TITLE_POLICY,
      _asset_name: f.TITLE_ID,
    });
    expect(calls[0]?.init?.credentials).toBe("omit");
  });

  it("turns the demo title's transactions into its story, newest first", async () => {
    stubApi(f.chainRoutes([], life));
    const txs = [5, 4, 3, 2, 1].map((tag) => ({ txHash: f.txHashOf(tag), blockHeight: 5508000 + tag }));
    const events = await readEvents(f.TITLE_ID, txs, undefined, f.DEPLOYED);
    expect(events.map((event) => event.kind)).toEqual([
      "surrendered",
      "sold-atomic-swap",
      "listed",
      "pledged",
      "issued",
    ]);
    expect(events.map((event) => event.holderAfter)).toEqual([
      null,
      f.IMPORTER,
      f.EXPORTER,
      f.EXPORTER,
      f.EXPORTER,
    ]);
  });

  it("orders two transactions in one block by their place in it", async () => {
    const issue = { ...f.txInfoRow(1, { outputs: [title()], minted: f.titleMint("1") }), block_height: 77 };
    const pledge = {
      ...f.txInfoRow(2, { inputs: [title()], outputs: [title(S.pledged)], blockIndex: 4 }),
      block_height: 77,
    };
    stubApi({ "POST /api/chain/tx_info": json(200, [issue, pledge]) });
    const txs = [1, 2].map((tag) => ({ txHash: f.txHashOf(tag), blockHeight: 77 }));
    const events = await readEvents(f.TITLE_ID, txs, undefined, f.DEPLOYED);
    expect(events.map((event) => event.kind)).toEqual(["pledged", "issued"]);
  });

  it("fails the page rather than show a history with a gap", async () => {
    stubApi(f.chainRoutes([], [f.DEMO_LIFE[0]!]));
    const txs = [2, 1].map((tag) => ({ txHash: f.txHashOf(tag), blockHeight: 5508000 + tag }));
    await expect(readEvents(f.TITLE_ID, txs, undefined, f.DEPLOYED)).rejects.toMatchObject({
      name: "ChainError",
      reason: "bad-response",
    });
  });

  it("asks nothing when the title contract is not deployed", async () => {
    const { fetchStub } = stubApi({});
    expect(await readHistoryIndex(f.TITLE_ID, undefined, f.NOTHING_DEPLOYED)).toEqual({
      state: "not-deployed",
    });
    expect(await readEvents(f.TITLE_ID, [], undefined, f.DEPLOYED)).toEqual([]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("refuses an ID that is not a title ID before asking anything", async () => {
    const { fetchStub } = stubApi({});
    await expect(readHistoryIndex("BL-2026-0412", undefined, f.DEPLOYED)).rejects.toThrow(/title ID/);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("says when Koios limits requests", async () => {
    stubApi({ "GET /api/chain/asset_txs": json(429, {}) });
    await expect(readHistoryIndex(f.TITLE_ID, undefined, f.DEPLOYED)).rejects.toBeInstanceOf(ChainError);
  });
});

describe("answers recorded from Koios Preprod", () => {
  // Recorded on 9 Dec 2026 through the relay, for a token that is not ClearShade's: these check
  // the shape of real answers, which the hand-made transactions above are built to.
  it("reads a real asset_txs answer", async () => {
    stubApi({ "GET /api/chain/asset_txs": json(200, recordedAssetTxs) });
    const { data } = await assetTxs("01".repeat(28), "ab".repeat(32));
    expect(data.length).toBe(recordedAssetTxs.length);
    expect(data.every((tx) => /^[0-9a-f]{64}$/.test(tx.txHash) && tx.blockHeight > 0)).toBe(true);
    expect([...data].sort((a, b) => b.blockHeight - a.blockHeight)).toEqual(data);
  });

  it("reads a real tx_info answer, and calls a stranger's transaction unrecognised", async () => {
    stubApi({ "POST /api/chain/tx_info": json(200, recordedTxInfo) });
    const { data } = await txInfo(recordedTxInfo.map((tx) => tx.tx_hash));
    expect(data).toHaveLength(recordedTxInfo.length);
    const [tx] = data;
    expect(tx?.inputs.length).toBeGreaterThan(0);
    expect(tx?.outputs.length).toBeGreaterThan(0);
    expect(tx?.outputs.every((output) => output.address.startsWith("addr_test1"))).toBe(true);
    expect(tx && deriveEvent(tx, TOKEN).kind).toBe("unrecognised");
  });
});
