import { describe, expect, it } from "vitest";

import { ChainError } from "@/lib/chain/koios";
import { readChainTitle } from "@/lib/wallet/chain-title";

import { DEPOSIT, listedDatum, TITLE_ADDRESS, TITLE_ID, TITLE_POLICY, TITLE_UTXO } from "./buy-fixtures";
import * as f from "./chain-fixtures";
import { PAYMENT_KEY } from "./fake-cip30";
import { json, problem, stubApi } from "./helpers";
import { CHAIN_TITLE, chainRecord } from "./importer-fixtures";

/*
 * Where the importer's check gets the title from: Cardano, through the same reader as the verify
 * page; or, only while no API is configured, the stand-in's record.
 */

const keysOf = (calls: { key: string }[]) => calls.map((call) => call.key).sort();

describe("with a platform API: read from Cardano", () => {
  const read = (utxos: unknown[], deployments = f.DEPLOYED) => {
    const stub = stubApi(f.chainRoutes(utxos));
    return readChainTitle(f.TITLE_ID, undefined, deployments, false).then((result) => ({
      result,
      calls: stub.calls,
    }));
  };

  it("gives the output that holds the title, its datum, and this deployment's contracts", async () => {
    const { result, calls } = await read([f.titleUtxo(f.STATUS.listedPledgedSwap), f.registryUtxo()]);
    expect(result).toMatchObject({
      state: "ok",
      source: "cardano",
      title: { policyId: f.TITLE_POLICY, address: f.TITLE_ADDRESS },
      deposit: { policyId: f.DEPOSIT_POLICY, assetName: "745553442d44" },
      utxo: { txHash: "9d".repeat(32), index: 0 },
      datum: { holder: f.EXPORTER, status: { kind: "Listed" } },
    });
    // Cardano is asked, and the platform is not.
    expect(keysOf(calls)).toEqual(["GET /api/chain/tip", "POST /api/chain/asset_utxos"]);
  });

  it("names the output by its own place in its transaction", async () => {
    const { result } = await read([{ ...f.titleUtxo(), tx_hash: "8c".repeat(32), tx_index: 3 }]);
    expect(result).toMatchObject({ state: "ok", utxo: { txHash: "8c".repeat(32), index: 3 } });
  });

  it("says the title is not there when no output holds it", async () => {
    expect((await read([f.registryUtxo()])).result).toEqual({ state: "not-found" });
  });

  it.each([
    [
      "sits at another address than the title contract's",
      [f.utxo(f.TITLE_TOKEN, f.OTHER_ADDRESS, f.titleData())],
    ],
    ["is held twice", [f.titleUtxo(), { ...f.titleUtxo(), tx_hash: "8c".repeat(32) }]],
    ["carries no datum", [f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, null)]],
    ["carries a datum that is not a title's", [f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.int(1))]],
  ])("does not believe a token that %s", async (_, utxos) => {
    expect((await read(utxos)).result).toEqual({ state: "rejected" });
  });

  it.each([
    ["the title contract", { ...f.DEPLOYED, title: null }],
    ["tUSD-D", { ...f.DEPLOYED, deposit: null }],
  ])("asks nobody while %s is not deployed", async (_, deployments) => {
    const { result, calls } = await read([f.titleUtxo()], deployments);
    expect(result).toEqual({ state: "not-deployed" });
    expect(calls).toEqual([]);
  });

  it("fails, and does not fall back on anyone else, when Cardano cannot be asked", async () => {
    const { calls } = stubApi({
      "GET /api/chain/tip": json(502, { title: "bad gateway" }),
      "POST /api/chain/asset_utxos": json(502, { title: "bad gateway" }),
    });
    await expect(readChainTitle(f.TITLE_ID, undefined, f.DEPLOYED, false)).rejects.toBeInstanceOf(ChainError);
    expect(calls.every((call) => call.key.includes("/api/chain/"))).toBe(true);
  });

  it("never asks the stand-in's chain record", async () => {
    const { calls } = await read([f.titleUtxo()]);
    expect(calls.some((call) => call.key.includes("/v1/"))).toBe(false);
  });
});

describe("without one: the stand-in's record", () => {
  const read = (answer: Response) => {
    const stub = stubApi({ [CHAIN_TITLE]: answer });
    return readChainTitle(TITLE_ID, undefined, f.DEPLOYED, true).then((result) => ({
      result,
      calls: stub.calls,
    }));
  };

  it("reads the record, and marks it as the stand-in's so the page can say so", async () => {
    const { result, calls } = await read(chainRecord());
    expect(result).toEqual({
      state: "ok",
      source: "stand-in",
      title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
      deposit: DEPOSIT,
      utxo: TITLE_UTXO,
      datum: listedDatum(),
    });
    // The contracts are the record's own, not this deployment's: Cardano is not asked at all.
    expect(keysOf(calls)).toEqual([CHAIN_TITLE]);
    expect(
      result.state === "ok" && result.datum.status.kind === "Listed" && result.datum.status.terms.buyer,
    ).toBe(PAYMENT_KEY);
  });

  it("says the title is not there on a 404", async () => {
    expect((await read(problem(404, "not-found"))).result).toEqual({ state: "not-found" });
  });

  it.each([
    [
      "a mainnet title address",
      {
        title: {
          policyId: TITLE_POLICY,
          address: "addr1wxs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgq0000000",
        },
      },
    ],
    ["a policy of the wrong length", { title: { policyId: "1a".repeat(27), address: TITLE_ADDRESS } }],
    ["an output index that is not a whole number", { utxo: { ...TITLE_UTXO, index: 1.5 } }],
    ["a datum that is not hexadecimal", { datum: "xyz" }],
    ["a datum that is not CBOR", { datum: "ff" }],
    ["a datum with bytes left over", { datum: "d8798000" }],
    ["a datum that is not a title's", { datum: "d87980" }],
  ])("does not believe a record with %s", async (_, change) => {
    expect((await read(chainRecord(undefined, change))).result).toEqual({ state: "rejected" });
  });

  it("fails as Cardano would when the stand-in does not answer", async () => {
    stubApi({ [CHAIN_TITLE]: problem(503, "service-unavailable") });
    await expect(readChainTitle(TITLE_ID, undefined, f.DEPLOYED, true)).rejects.toBeInstanceOf(ChainError);
  });
});

describe("either way", () => {
  it.each([true, false])("asks nobody about an ID that is not a title's (stand-in: %s)", async (standIn) => {
    const { calls } = stubApi({});
    for (const id of ["", "BL-2026-0412", TITLE_ID.toUpperCase(), `${TITLE_ID}00`, "../../v1/auth/session"])
      expect(await readChainTitle(id, undefined, f.DEPLOYED, standIn)).toEqual({ state: "not-found" });
    expect(calls).toEqual([]);
  });
});
