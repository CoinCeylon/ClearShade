import { describe, expect, it } from "vitest";

import { networkConfig, parseMidnightNetwork } from "../src/lib/midnight-wallet.js";

describe("Midnight networks", () => {
  it("accepts test networks only", () => {
    expect(parseMidnightNetwork("preview")).toBe("preview");
    expect(() => parseMidnightNetwork("mainnet")).toThrow(/test networks only/);
  });

  it("never points Preview at a local .env", () => {
    const local = {
      MIDNIGHT_NETWORK_ID: "undeployed",
      MIDNIGHT_INDEXER_URL: "http://127.0.0.1:8088/api/v4/graphql",
    };
    expect(networkConfig("preview", local).indexer).toBe(
      "https://indexer.preview.midnight.network/api/v4/graphql",
    );
    expect(networkConfig("undeployed", local).indexer).toBe("http://127.0.0.1:8088/api/v4/graphql");
  });
});
