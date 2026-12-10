import { describe, expect, it } from "vitest";

import {
  formatDust,
  formatNight,
  minimumDust,
  networkConfig,
  parseMidnightNetwork,
  parseNight,
} from "../src/lib/midnight-wallet.js";

describe("tNIGHT amounts", () => {
  it("reads whole and decimal tNIGHT as Stars (10^6 per tNIGHT)", () => {
    expect(parseNight("250")).toBe(250_000_000n);
    expect(parseNight("12.5")).toBe(12_500_000n);
    expect(parseNight("0.000001")).toBe(1n);
  });

  it("refuses zero, negative, too precise and malformed amounts", () => {
    for (const bad of ["0", "0.0", "-5", "1.0000001", "1e3", "", "abc", "1,000"])
      expect(() => parseNight(bad), bad).toThrow();
  });

  it("formats balances without losing the whole part", () => {
    expect(formatNight(1_234_500_000n)).toBe("1234.500000");
    expect(formatDust(60n * 10n ** 15n)).toBe("60.000000");
  });
});

describe("DUST readiness", () => {
  it("defaults to 60 DUST, as the official examples wait for", () => {
    expect(minimumDust({})).toBe(60n * 10n ** 15n);
    expect(minimumDust({ MIDNIGHT_MIN_DUST: "1.5" })).toBe(1_500n * 10n ** 12n);
    expect(() => minimumDust({ MIDNIGHT_MIN_DUST: "lots" })).toThrow();
  });
});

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
