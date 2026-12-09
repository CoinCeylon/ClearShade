import { describe, expect, it } from "vitest";

import { parseDeployment } from "../src/index.js";

const h28 = (c: string) => c.repeat(56);
const h32 = (c: string) => c.repeat(64);
const address = `addr_test1w${"q".repeat(53)}`;

const sample = {
  network: "preprod",
  networkId: 0,
  aiken: "1.1.24",
  traceLevel: "silent",
  alwaysFail: { scriptHash: h28("a"), address },
  registry: {
    seed: { txHash: h32("1"), outputIndex: 0 },
    scriptHash: h28("b"),
    policyId: h28("b"),
    address,
    assetName: "7265676973747279",
    blueprintHash: h28("c"),
    bootstrapTx: h32("2"),
    referenceScript: { txHash: h32("3"), outputIndex: 0 },
  },
  deposit: {
    params: [h28("b")],
    scriptHash: h28("d"),
    policyId: h28("d"),
    assetName: "745553442d44",
    blueprintHash: h28("e"),
    referenceScript: { txHash: h32("4"), outputIndex: 0 },
  },
  title: null,
};

describe("deployment file", () => {
  it("accepts the shape the deploy script writes", () => {
    expect(parseDeployment(sample)).toEqual(sample);
  });

  it("accepts a file with nothing deployed yet", () => {
    expect(() => parseDeployment({ ...sample, registry: null, deposit: null })).not.toThrow();
  });

  it("refuses a mainnet network or address", () => {
    expect(() => parseDeployment({ ...sample, network: "mainnet" })).toThrow();
    expect(() => parseDeployment({ ...sample, networkId: 1 })).toThrow();
    expect(() =>
      parseDeployment({
        ...sample,
        alwaysFail: { scriptHash: h28("a"), address: `addr1w${"q".repeat(53)}` },
      }),
    ).toThrow();
  });

  it("refuses unknown fields and malformed hashes", () => {
    expect(() => parseDeployment({ ...sample, extra: 1 })).toThrow();
    expect(() => parseDeployment({ ...sample, deposit: { ...sample.deposit, policyId: "abc" } })).toThrow();
  });
});
