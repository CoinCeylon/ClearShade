import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { addressHex } from "../src/chain/address.js";
import { parseApproveArgs } from "../src/cli/saga-approve.js";
import { logOnlyCoreBanking } from "../src/core-banking.js";
import { failureReason, STEPS } from "../src/saga/runner.js";
import { cardanoWiring } from "../src/saga/wire.js";
import { MidnightNotReady } from "../src/midnight/client.js";
import { PlatformProblem, PlatformUnavailable } from "../src/platform/client.js";

/** The committed Preprod deployment record: the registry is deployed, the title contract not yet. */
const DEPLOYMENT = JSON.parse(
  readFileSync(new URL("../../../deployments/preprod.json", import.meta.url), "utf8"),
) as {
  registry: { policyId: string; address: string };
  title: unknown;
};
/** TEST VALUE: a test-network address that stands for the platform's fee sponsor. */
const SPONSOR = "addr_test1wq5gl6nh5rm8f3sgp2ka3mfu5skdt2fqhu0spsxnucesdeqxrttf6";
const TITLE = {
  policyId: "ab".repeat(28),
  address: DEPLOYMENT.registry.address,
  referenceScript: { txHash: "22".repeat(32), outputIndex: 0 },
};
const base = {
  koiosUrl: "https://preprod.koios.rest/api/v1",
  explorerTxUrl: "https://preprod.cardanoscan.io/transaction/{hash}",
};

describe("the saga's Cardano settings", () => {
  it("does not pledge while the title contract is not deployed", () => {
    expect(DEPLOYMENT.title).toBeNull();
    expect(
      cardanoWiring({ ...base, deployment: DEPLOYMENT, feeSponsorAddress: SPONSOR }).settings,
    ).toBeNull();
  });

  it("does not pledge without a fee sponsor address", () => {
    expect(cardanoWiring({ ...base, deployment: { ...DEPLOYMENT, title: TITLE } }).settings).toBeNull();
  });

  it("pledges with a title contract and a fee sponsor, from the deployment record alone", () => {
    const { settings } = cardanoWiring({
      ...base,
      deployment: { ...DEPLOYMENT, title: TITLE },
      feeSponsorAddress: SPONSOR,
    });
    expect(settings).toEqual({
      titlePolicyId: TITLE.policyId,
      titleAddress: addressHex(TITLE.address),
      titleScriptRef: TITLE.referenceScript,
      feeSponsorAddress: addressHex(SPONSOR),
      slotConfig: { zeroTime: 1_655_769_600_000, zeroSlot: 86_400, slotLength: 1000 },
      explorerTxUrl: base.explorerTxUrl,
    });
  });

  it("treats a title entry it cannot read as no title contract, and refuses another network", () => {
    expect(
      cardanoWiring({
        ...base,
        deployment: { ...DEPLOYMENT, title: { scriptHash: "ab".repeat(28) } },
        feeSponsorAddress: SPONSOR,
      }).settings,
    ).toBeNull();
    expect(() => cardanoWiring({ ...base, deployment: { ...DEPLOYMENT, network: "mainnet" } })).toThrow();
    expect(() => cardanoWiring({ ...base, deployment: { network: "preprod" } })).toThrow();
  });

  it("reads nothing from a chain whose registry is not deployed", async () => {
    const { chain, settings } = cardanoWiring({ ...base, deployment: { ...DEPLOYMENT, registry: null } });
    expect(settings).toBeNull();
    await expect(chain.tipSlot()).rejects.toMatchObject({ code: "cardano_not_deployed" });
    await expect(chain.titleByToken("ef".repeat(32))).rejects.toMatchObject({ code: "cardano_not_deployed" });
  });

  it("reads the chain through Koios at the address it was given", async () => {
    const urls: string[] = [];
    const { chain } = cardanoWiring({
      ...base,
      deployment: DEPLOYMENT,
      fetch: (url) => {
        urls.push(url);
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([{ abs_slot: 7 }]) });
      },
    });
    await expect(chain.tipSlot()).resolves.toBe(7);
    expect(urls).toEqual(["https://preprod.koios.rest/api/v1/tip"]);
  });
});

describe("saga:approve", () => {
  it("reads the request, the amount and the tenor, with a pledge as the default method", () => {
    expect(parseApproveArgs(["req-1", "--amount", "250000.00", "--tenor-days", "90"])).toEqual({
      requestId: "req-1",
      approval: {
        amount: "250000.00",
        currency: "USD",
        tenorDays: 90,
        collateralMethod: "claim_and_pledge",
        clientRef: "req-1",
      },
    });
    expect(
      parseApproveArgs([
        "req-1",
        "--tenor-days",
        "30",
        "--amount",
        "10",
        "--method",
        "claim_only",
        "--currency",
        "EUR",
        "--client-ref",
        "c-9",
        "--bank",
        "a",
      ]).approval,
    ).toEqual({
      amount: "10",
      currency: "EUR",
      tenorDays: 30,
      collateralMethod: "claim_only",
      clientRef: "c-9",
    });
  });

  it.each<[string, string[]]>([
    ["the first argument is the request ID", []],
    ["the first argument is the request ID", ["--amount", "1", "--tenor-days", "1"]],
    ["--amount and --tenor-days are needed", ["req-1", "--amount", "1"]],
    ["--amount and --tenor-days are needed", ["req-1", "--tenor-days", "1"]],
    ["--tenor-days is a whole number of days", ["req-1", "--amount", "1", "--tenor-days", "1.5"]],
    [
      "--method is claim_and_pledge or claim_only",
      ["req-1", "--amount", "1", "--tenor-days", "1", "--method", "none"],
    ],
  ])("says %s", (message, argv) => {
    expect(() => parseApproveArgs(argv)).toThrow(message);
  });
});

describe("the saga's small parts", () => {
  it("has a step for every number from 2 to 11; step 1 is the intake", () => {
    expect(Object.keys(STEPS).map(Number)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it("records a failure as a code or a class name, never as its message", () => {
    expect(failureReason(new PlatformUnavailable(4, "HTTP 503"))).toBe("platform:unavailable");
    expect(failureReason(new PlatformProblem(409, { title: "Conflict about BL-123" }))).toBe(
      "platform:http_409",
    );
    expect(failureReason(new MidnightNotReady("syncing"))).toBe("midnight:wallet_not_ready");
    expect(
      failureReason(Object.assign(new Error("connect to postgres://u:p@h failed"), { code: "ECONNREFUSED" })),
    ).toBe("ECONNREFUSED");
    expect(failureReason(Object.assign(new Error("x"), { code: "has spaces and a secret" }))).toBe("Error");
    expect(failureReason(new TypeError("the bill BL-123 could not be read"))).toBe("TypeError");
    expect(failureReason("text")).toBe("error");
  });

  it("the default core banking client only logs the loan's ID", async () => {
    const lines: { fields: Record<string, unknown>; message: string }[] = [];
    const client = logOnlyCoreBanking({ info: (fields, message) => lines.push({ fields, message }) });
    const result = await client.disburse({
      loanId: "loan-1",
      idempotencyKey: "loan-1",
      amount: "250000.00",
      currency: "USD",
      clientRef: "client-7",
    });
    expect(result).toEqual({ reference: "log-only:loan-1" });
    expect(lines).toEqual([
      {
        fields: { loanId: "loan-1" },
        message: "disbursement requested (no core banking system is connected)",
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain("250000");
    expect(JSON.stringify(lines)).not.toContain("client-7");
  });
});
