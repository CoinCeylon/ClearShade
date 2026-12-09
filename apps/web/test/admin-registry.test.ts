import { describe, expect, it, vi } from "vitest";

import { readAdminRegistry } from "@/lib/admin/registry";
import { bytesToHex, decodeCbor } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { cbor, encodeRegistryDatum, plutus } from "@/lib/cardano/write";
import { ChainError } from "@/lib/chain/koios";
import { decodeRegistryDatum } from "@/lib/chain/registry-datum";

import { CHAIN_REGISTRY, chainRegistry, registry, REGISTRY_TOKEN, REGISTRY_UTXO } from "./admin-fixtures";
import * as f from "./chain-fixtures";
import { json, problem, stubApi } from "./helpers";

/*
 * Where the admin's screens get the registry from: Cardano, through the same reader as the verify
 * page; or, only while no API is configured, the stand-in's record.
 */

const keysOf = (calls: { key: string }[]) => calls.map((call) => call.key).sort();

describe("encodeRegistryDatum", () => {
  it("writes what decodeRegistryDatum reads", () => {
    const datum = registry();
    expect(decodeRegistryDatum(plutusJson(decodeCbor(encodeRegistryDatum(datum))))).toEqual(datum);
  });

  it("writes a registry with no carrier and no bank", () => {
    const datum = registry({ carriers: [], banks: [] });
    expect(decodeRegistryDatum(plutusJson(decodeCbor(encodeRegistryDatum(datum))))).toEqual(datum);
  });

  it("keeps the order of every list", () => {
    const datum = registry({
      carriers: [
        { key: f.BANK_C, codeHex: "5a5a", code: "ZZ" },
        { key: f.CARRIER, codeHex: f.DEMO_CODE, code: "DEMO" },
      ],
      banks: [f.BANK_C, f.LENDER],
      admins: [...f.ADMINS].reverse(),
    });
    expect(decodeRegistryDatum(plutusJson(decodeCbor(encodeRegistryDatum(datum))))).toEqual(datum);
  });
});

describe("with a platform API: read from Cardano", () => {
  const read = (utxos: unknown[], deployments = f.DEPLOYED) => {
    const stub = stubApi(f.chainRoutes(utxos));
    return readAdminRegistry(undefined, deployments, false).then((result) => ({ result, calls: stub.calls }));
  };

  it("gives the output that holds the registry token, its datum, and where it was read", async () => {
    const { result, calls } = await read([f.registryUtxo(), f.titleUtxo()]);
    expect(result).toMatchObject({
      state: "ok",
      source: "cardano",
      token: f.DEPLOYED.registry,
      utxo: { txHash: "5e".repeat(32), index: 0 },
      datum: registry(),
      chain: { blockHeight: f.BLOCK },
    });
    // Cardano is asked, and the platform is not.
    expect(keysOf(calls)).toEqual(["GET /api/chain/tip", "POST /api/chain/asset_utxos"]);
  });

  it("names the output by its own place in its transaction", async () => {
    const { result } = await read([{ ...f.registryUtxo(), tx_hash: "8c".repeat(32), tx_index: 2 }]);
    expect(result).toMatchObject({ state: "ok", utxo: { txHash: "8c".repeat(32), index: 2 } });
  });

  it("says the registry is not there when no output holds its token", async () => {
    expect((await read([f.titleUtxo()])).result).toEqual({ state: "not-found" });
  });

  it.each([
    [
      "sits at another address than the registry's",
      [f.utxo(f.REGISTRY_TOKEN, f.OTHER_ADDRESS, f.registryData())],
    ],
    ["is held twice", [f.registryUtxo(), { ...f.registryUtxo(), tx_hash: "8c".repeat(32) }]],
    ["carries no datum", [f.utxo(f.REGISTRY_TOKEN, f.REGISTRY_ADDRESS, null)]],
    ["carries a datum that is not a registry's", [f.utxo(f.REGISTRY_TOKEN, f.REGISTRY_ADDRESS, f.int(1))]],
  ])("does not believe a token that %s", async (_, utxos) => {
    expect((await read(utxos)).result).toEqual({ state: "rejected" });
  });

  it("asks nobody while no registry is recorded for the deployment", async () => {
    const { result, calls } = await read([f.registryUtxo()], { ...f.DEPLOYED, registry: null });
    expect(result).toEqual({ state: "not-deployed" });
    expect(calls).toEqual([]);
  });

  it("fails, and does not fall back on the platform, when Cardano cannot be asked", async () => {
    const { calls } = stubApi({
      "GET /api/chain/tip": json(502, { title: "bad gateway" }),
      "POST /api/chain/asset_utxos": json(502, { title: "bad gateway" }),
    });
    await expect(readAdminRegistry(undefined, f.DEPLOYED, false)).rejects.toBeInstanceOf(ChainError);
    expect(calls.every((call) => call.key.includes("/api/chain/"))).toBe(true);
  });
});

describe("without one: the stand-in's record", () => {
  const read = (answer: Response) => {
    const stub = stubApi({ [CHAIN_REGISTRY]: answer });
    return readAdminRegistry(undefined, f.DEPLOYED, true).then((result) => ({ result, calls: stub.calls }));
  };

  it("reads the record, and marks it as the stand-in's so the page can say so", async () => {
    const { result, calls } = await read(json(200, chainRegistry()));
    expect(result).toEqual({
      state: "ok",
      source: "stand-in",
      token: REGISTRY_TOKEN,
      utxo: REGISTRY_UTXO,
      datum: registry(),
      chain: null,
    });
    // Cardano is not asked at all: there is nothing of the stand-in's on it.
    expect(keysOf(calls)).toEqual([CHAIN_REGISTRY]);
  });

  it("says the registry is not there when the stand-in has none", async () => {
    expect((await read(problem(404, "not-found"))).result).toEqual({ state: "not-found" });
  });

  it.each([
    ["has no datum", { ...chainRegistry(), datum: undefined }],
    [
      "names an output by a hash of the wrong length",
      { ...chainRegistry(), utxo: { txHash: "5e", index: 0 } },
    ],
    ["names a mainnet address", { ...chainRegistry(), registry: { ...REGISTRY_TOKEN, address: "addr1qxy" } }],
    ["holds a datum that is not CBOR", { ...chainRegistry(), datum: "ff" }],
    ["holds a datum that is not a registry's", { ...chainRegistry(), datum: bytesToHex(plutus.int(1)) }],
    [
      "holds a registry of a version it does not know",
      {
        ...chainRegistry(),
        datum: bytesToHex(
          plutus.constr(0, [plutus.int(2), cbor.map([]), cbor.array([]), cbor.array([]), plutus.int(1)]),
        ),
      },
    ],
  ])("does not believe a record that %s", async (_, answer) => {
    expect((await read(json(200, answer))).result).toEqual({ state: "rejected" });
  });

  it("fails when the stand-in does not answer", async () => {
    stubApi({ [CHAIN_REGISTRY]: problem(500, "internal") });
    await expect(readAdminRegistry(undefined, f.DEPLOYED, true)).rejects.toBeInstanceOf(ChainError);
  });

  it("lets a caller cancel its own read", async () => {
    const stop = new AbortController();
    stop.abort();
    vi.stubGlobal("fetch", () => Promise.reject(new DOMException("Aborted", "AbortError")));
    await expect(readAdminRegistry(stop.signal, f.DEPLOYED, true)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
