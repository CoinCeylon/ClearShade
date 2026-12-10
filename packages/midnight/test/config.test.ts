import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  explorerUrl,
  midnightConfig,
  midnightConfigFromEnv,
  MidnightNetworkConfigSchema,
  parseMidnightNetwork,
} from "../src/index.js";

describe("Midnight network configuration", () => {
  it("has a preset for the local network and for Preview", () => {
    const local = midnightConfig("undeployed");
    expect(local).toMatchObject({
      networkId: "undeployed",
      node: "http://127.0.0.1:9944",
      nodeWS: "ws://127.0.0.1:9944",
      indexer: "http://127.0.0.1:8088/api/v4/graphql",
      indexerWS: "ws://127.0.0.1:8088/api/v4/graphql/ws",
      proofServer: "http://127.0.0.1:6300",
      explorerTxUrl: "",
    });
    const preview = midnightConfig("preview");
    expect(preview).toMatchObject({
      networkId: "preview",
      node: "https://rpc.preview.midnight.network",
      indexer: "https://indexer.preview.midnight.network/api/v4/graphql",
      indexerWS: "wss://indexer.preview.midnight.network/api/v4/graphql/ws",
      proofServer: "http://127.0.0.1:6300",
    });
  });

  it("points the zk configuration at the committed compiled contract", () => {
    const { zkConfigPath } = midnightConfig("undeployed");
    expect(zkConfigPath.endsWith(join("contracts", "midnight", "managed", "financing_registry"))).toBe(true);
    expect(existsSync(join(zkConfigPath, "compiler", "contract-manifest.json"))).toBe(true);
    expect(existsSync(join(zkConfigPath, "keys", "registerClaim.verifier"))).toBe(true);
  });

  describe("config_rejects_unknown_network", () => {
    it("takes the two test networks and nothing else", () => {
      expect(parseMidnightNetwork("undeployed")).toBe("undeployed");
      expect(parseMidnightNetwork("preview")).toBe("preview");
      expect(parseMidnightNetwork(undefined)).toBe("undeployed");
      expect(parseMidnightNetwork(undefined, "preview")).toBe("preview");
      for (const network of ["mainnet", "preprod", "testnet", "Preview", "", "local"])
        expect(() => parseMidnightNetwork(network)).toThrow(/test networks only/);
      expect(() => parseMidnightNetwork(undefined, "mainnet")).toThrow(/test networks only/);
    });

    it("refuses a configuration whose network ID is not one of them", () => {
      const preview = midnightConfig("preview");
      expect(() => MidnightNetworkConfigSchema.parse({ ...preview, networkId: "mainnet" })).toThrow();
      expect(() => MidnightNetworkConfigSchema.parse({ ...preview, extra: true })).toThrow();
    });
  });

  it("refuses a proof server that is not on this machine", () => {
    for (const proofServer of ["http://127.0.0.1:6300", "http://localhost:6301", "http://[::1]:6300"])
      expect(midnightConfig("preview", { proofServer }).proofServer).toBe(proofServer);
    for (const proofServer of [
      "https://proofs.example.org",
      "http://10.0.0.5:6300",
      "http://127.0.0.1.example.org:6300",
      "http://proof-server:6300",
    ])
      expect(() => midnightConfig("preview", { proofServer })).toThrow(/must be on this machine/);
  });

  it("refuses URLs of the wrong kind", () => {
    expect(() => midnightConfig("undeployed", { indexer: "ws://127.0.0.1:8088/api/v4/graphql" })).toThrow();
    expect(() => midnightConfig("undeployed", { indexerWS: "http://127.0.0.1:8088/ws" })).toThrow();
    expect(() => midnightConfig("undeployed", { node: "not a url" })).toThrow();
    expect(() => midnightConfig("undeployed", { zkConfigPath: "" })).toThrow();
    expect(() => midnightConfig("preview", { explorerTxUrl: "https://explorer.example.org/tx/" })).toThrow();
  });

  it("ignores an override that is undefined", () => {
    expect(midnightConfig("undeployed", { node: undefined }).node).toBe("http://127.0.0.1:9944");
  });

  describe("settings from the environment", () => {
    const local = {
      MIDNIGHT_NETWORK_ID: "undeployed",
      MIDNIGHT_NODE_URL: "http://127.0.0.1:19944",
      MIDNIGHT_INDEXER_URL: "http://127.0.0.1:18088/api/v4/graphql",
      MIDNIGHT_INDEXER_WS_URL: "ws://127.0.0.1:18088/api/v4/graphql/ws",
      PROOF_SERVER_URL: "http://127.0.0.1:16300",
    };

    it("apply to the network they are written for", () => {
      expect(midnightConfigFromEnv("undeployed", local)).toMatchObject({
        node: "http://127.0.0.1:19944",
        nodeWS: "ws://127.0.0.1:19944",
        indexer: "http://127.0.0.1:18088/api/v4/graphql",
        indexerWS: "ws://127.0.0.1:18088/api/v4/graphql/ws",
        proofServer: "http://127.0.0.1:16300",
      });
    });

    it("never point Preview at localhost, except for the proof server, which is always local", () => {
      expect(midnightConfigFromEnv("preview", local)).toMatchObject({
        node: "https://rpc.preview.midnight.network",
        nodeWS: "wss://rpc.preview.midnight.network",
        indexer: "https://indexer.preview.midnight.network/api/v4/graphql",
        indexerWS: "wss://indexer.preview.midnight.network/api/v4/graphql/ws",
        proofServer: "http://127.0.0.1:16300",
      });
    });

    it("fall back to the preset when nothing is set", () => {
      expect(midnightConfigFromEnv("preview", {})).toEqual(midnightConfig("preview"));
    });
  });

  it("builds an explorer link from the transaction hash, or none on a network with no explorer", () => {
    expect(explorerUrl(midnightConfig("preview"), "00ab")).toBe(
      "https://preview.midnightexplorer.com/transactions/00ab",
    );
    expect(explorerUrl(midnightConfig("undeployed"), "00ab")).toBe("");
    expect(explorerUrl({ explorerTxUrl: "https://explorer.example.org/tx/{hash}" }, "a/b")).toBe(
      "https://explorer.example.org/tx/a%2Fb",
    );
  });
});
