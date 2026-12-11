import { existsSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  explorerUrl,
  isPrivateHost,
  midnightConfig,
  midnightConfigFromEnv,
  MidnightNetworkConfigSchema,
  parseMidnightNetwork,
  parseProofServerHosts,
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

  describe("a proof server beside a bank node in a container", () => {
    it("is accepted only on a host the deployment allows by name", () => {
      const allowed = { proofServerHosts: ["proof-server", "10.0.0.5"] };
      expect(
        midnightConfig("preview", { proofServer: "http://proof-server:6300" }, allowed).proofServer,
      ).toBe("http://proof-server:6300");
      expect(midnightConfig("preview", { proofServer: "http://10.0.0.5:6300" }, allowed).proofServer).toBe(
        "http://10.0.0.5:6300",
      );
      // Loopback needs no entry.
      expect(midnightConfig("preview", { proofServer: "http://127.0.0.1:6300" }, allowed)).toBeDefined();
      // A host that is not on the list is refused, private or not.
      for (const proofServer of [
        "http://other-server:6300",
        "http://10.0.0.6:6300",
        "http://192.168.1.4:6300",
      ])
        expect(() => midnightConfig("preview", { proofServer }, allowed)).toThrow(
          /PROOF_SERVER_ALLOWED_HOSTS/,
        );
    });

    it("refuses a public address in every case, listed or not", () => {
      for (const host of [
        "8.8.8.8",
        "proofs.example.org",
        "172.32.0.1",
        "[2001:db8::1]",
        "proof-server.example.org",
      ]) {
        expect(
          () =>
            midnightConfig("preview", { proofServer: `http://${host}:6300` }, { proofServerHosts: [host] }),
          host,
        ).toThrow(/PROOF_SERVER_ALLOWED_HOSTS/);
      }
    });

    it("reads the list from PROOF_SERVER_ALLOWED_HOSTS, empty by default", () => {
      expect(parseProofServerHosts(undefined)).toEqual([]);
      expect(parseProofServerHosts("")).toEqual([]);
      expect(parseProofServerHosts(" proof-server , Proof-Server,10.1.2.3 ,")).toEqual([
        "proof-server",
        "10.1.2.3",
      ]);
      const env = {
        PROOF_SERVER_URL: "http://proof-server:6300",
        PROOF_SERVER_ALLOWED_HOSTS: "proof-server",
      };
      expect(midnightConfigFromEnv("preview", env).proofServer).toBe("http://proof-server:6300");
      expect(() =>
        midnightConfigFromEnv("preview", { PROOF_SERVER_URL: "http://proof-server:6300" }),
      ).toThrow(/PROOF_SERVER_ALLOWED_HOSTS/);
    });

    it("refuses a list that names a public address or a dotted name, and says nothing of its content", () => {
      for (const list of [
        "8.8.8.8",
        "proof-server,proofs.example.org",
        "1.2.3",
        "256.1.1.1",
        "[2001:db8::1]",
        "a b",
      ]) {
        let message = "";
        try {
          parseProofServerHosts(list);
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message, list).toMatch(/may list only container host names/);
        expect(message).not.toContain(list);
      }
    });

    it("tells private hosts from public ones", () => {
      for (const host of [
        "127.0.0.1",
        "localhost",
        "[::1]",
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.0.9",
        "proof-server",
        "ps1",
        "[fd00::1]",
        "[fc12:3456::9]",
      ])
        expect(isPrivateHost(host), host).toBe(true);
      for (const host of [
        "8.8.8.8",
        "172.15.0.1",
        "172.32.0.1",
        "192.169.0.1",
        "11.0.0.1",
        "example.org",
        "a.b",
        "[2001:db8::1]",
        "[fe80::1]",
        "",
        "-bad",
        "1234",
        "999.1.1.1",
      ])
        expect(isPrivateHost(host), host).toBe(false);
    });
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
