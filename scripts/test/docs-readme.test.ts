import type { Deployment } from "@clearshade/cardano";
import { describe, expect, it } from "vitest";

import { DemoRunSchema, renderDemoRun, renderDeployedContracts } from "../src/docs/readme.js";

/* The README's generated blocks (#53). Every hash and address here is made up. */

const EXPLORER = "https://preprod.cardanoscan.io";
const TX = (byte: string) => byte.repeat(32);
const REGISTRY = "1a".repeat(28);
const DEPOSIT = "2b".repeat(28);
const TITLE = "3c".repeat(28);
const REGISTRY_ADDRESS = `addr_test1w${"r".repeat(53)}`;
const TITLE_ADDRESS = `addr_test1w${"t".repeat(53)}`;
const FILES = { cardano: "deployments/preprod.json", midnight: "deployments/midnight-preview.json" };

function deployment(network: Deployment["network"] = "preprod"): Deployment {
  return {
    network,
    networkId: 0,
    aiken: "1.1.24",
    traceLevel: "silent",
    alwaysFail: { scriptHash: "0f".repeat(28), address: `addr_test1w${"f".repeat(53)}` },
    registry: {
      seed: { txHash: TX("5e"), outputIndex: 3 },
      scriptHash: REGISTRY,
      policyId: REGISTRY,
      address: REGISTRY_ADDRESS,
      assetName: "7265676973747279",
      blueprintHash: "9c".repeat(28),
      bootstrapTx: TX("b0"),
      referenceScript: { txHash: TX("c1"), outputIndex: 0 },
    },
    deposit: {
      params: [REGISTRY],
      scriptHash: DEPOSIT,
      policyId: DEPOSIT,
      assetName: "745553442d44",
      blueprintHash: "9d".repeat(28),
      referenceScript: { txHash: TX("d2"), outputIndex: 1 },
    },
    title: null,
  };
}

describe("renderDeployedContracts", () => {
  it("shows the policy IDs and the linked address of what is deployed, and says what is not", () => {
    expect(renderDeployedContracts(deployment(), null, FILES)).toBe(
      [
        "| Contract | Network | Policy ID (also the script hash) | Address |",
        "| --- | --- | --- | --- |",
        `| Member registry | Cardano Preprod | \`${REGISTRY}\` | [\`${REGISTRY_ADDRESS}\`](${EXPLORER}/address/${REGISTRY_ADDRESS}) |`,
        "| Title | Cardano Preprod | Not deployed yet | — |",
        `| Test deposit token (tUSD-D) | Cardano Preprod | \`${DEPOSIT}\` | None: it is a minting policy only |`,
        "| Financing registry | Midnight Preview | — | Not deployed yet |",
      ].join("\n"),
    );
  });

  it("shows the title contract once the deployment file has it", () => {
    const text = renderDeployedContracts(
      { ...deployment(), title: { scriptHash: TITLE, address: TITLE_ADDRESS } },
      null,
      FILES,
    );
    expect(text).toContain(
      `| Title | Cardano Preprod | \`${TITLE}\` | [\`${TITLE_ADDRESS}\`](${EXPLORER}/address/${TITLE_ADDRESS}) |`,
    );
  });

  it("points at the deployment file when the title entry has no plain hash, and invents nothing", () => {
    const text = renderDeployedContracts({ ...deployment(), title: { policy: { id: TITLE } } }, null, FILES);
    expect(text).toContain("| Title | Cardano Preprod | see `deployments/preprod.json` | — |");
  });

  it("says a missing registry or deposit policy is not deployed", () => {
    const text = renderDeployedContracts({ ...deployment(), registry: null, deposit: null }, null, FILES);
    expect(text).toContain("| Member registry | Cardano Preprod | Not deployed yet | — |");
    expect(text).toContain("| Test deposit token (tUSD-D) | Cardano Preprod | Not deployed yet | — |");
  });

  it("links nothing on the local devnet and names the network", () => {
    const text = renderDeployedContracts(deployment("devnet"), null, FILES);
    expect(text).not.toContain("https://");
    expect(text).toContain(
      `| Member registry | Cardano (devnet) | \`${REGISTRY}\` | \`${REGISTRY_ADDRESS}\` |`,
    );
  });

  it.each([
    ["contractAddress", { contractAddress: "02aa", network: "preview" }],
    ["address", { address: "02aa" }],
  ])("shows the Midnight contract address from the field %s", (_, midnight) => {
    expect(renderDeployedContracts(deployment(), midnight, FILES)).toContain(
      "| Financing registry | Midnight Preview | — | `02aa` |",
    );
  });

  it("prefers contractAddress when the Midnight file has both fields", () => {
    expect(
      renderDeployedContracts(deployment(), { address: "02bb", contractAddress: "02aa" }, FILES),
    ).toContain("| Financing registry | Midnight Preview | — | `02aa` |");
  });

  it.each([[{ deployedAt: "2026-12-11" }], [{ contractAddress: "" }], [{ contractAddress: 7 }], [["02aa"]]])(
    "points at the Midnight file when it exists without a readable address: %j",
    (midnight) => {
      expect(renderDeployedContracts(deployment(), midnight, FILES)).toContain(
        "| Financing registry | Midnight Preview | — | see `deployments/midnight-preview.json` |",
      );
    },
  );
});

describe("renderDemoRun", () => {
  const FILE = "docs/demo-run.json";
  const run = {
    date: "2026-12-12",
    validators: "validators-v1",
    steps: [
      { step: "Issue", chain: "cardano", tx: TX("a1") },
      { step: "Register the claim", chain: "midnight", tx: TX("b2") },
      { step: "Bank B's check", chain: "midnight", none: "it is a read" },
      { step: "Transfer of the pledged title", chain: "cardano", refused: "the title is pledged" },
    ],
  };

  it("says the run has not happened while there is no file", () => {
    expect(renderDemoRun(null, FILE)).toBe(
      "The final run has not happened yet. This table is filled from `docs/demo-run.json` once it has.",
    );
  });

  it("lists the steps in order: a link on Cardano, the bare hash on Midnight, the reason or the error text otherwise", () => {
    expect(renderDemoRun(run, FILE)).toBe(
      [
        "From `docs/demo-run.json`: the run of 2026-12-12, on the validators tagged `validators-v1`.",
        "",
        "| # | Step | Network | Transaction |",
        "| --- | --- | --- | --- |",
        `| 1 | Issue | Cardano Preprod | [\`${TX("a1")}\`](${EXPLORER}/transaction/${TX("a1")}) |`,
        `| 2 | Register the claim | Midnight Preview | \`${TX("b2")}\` |`,
        "| 3 | Bank B's check | Midnight Preview | No transaction: it is a read |",
        "| 4 | Transfer of the pledged title | Cardano Preprod | Refused, so there is no transaction: `the title is pledged` |",
      ].join("\n"),
    );
  });

  it("keeps an error text with a table separator, a line break or a back quote inside its cell", () => {
    const text = renderDemoRun(
      { ...run, steps: [{ step: "Transfer", chain: "cardano", refused: "failed | script `title`\nline 2" }] },
      FILE,
    );
    expect(text).toContain(
      "| 1 | Transfer | Cardano Preprod | Refused, so there is no transaction: `failed \\| script 'title' line 2` |",
    );
  });

  it("escapes a table separator in a step's name and in the reason for no transaction", () => {
    const text = renderDemoRun(
      { ...run, steps: [{ step: "List | Buy", chain: "cardano", none: "a | b" }] },
      FILE,
    );
    expect(text).toContain("| 1 | List \\| Buy | Cardano Preprod | No transaction: a \\| b |");
  });

  it("accepts a Midnight identifier longer than 32 bytes", () => {
    const id = `00${TX("b2")}`;
    expect(renderDemoRun({ ...run, steps: [{ step: "Deploy", chain: "midnight", tx: id }] }, FILE)).toContain(
      `| 1 | Deploy | Midnight Preview | \`${id}\` |`,
    );
  });

  const refused = (change: object, message: RegExp | string) =>
    expect(() => renderDemoRun({ ...run, ...change }, FILE)).toThrow(message);

  it.each([
    ["too short", TX("a1").slice(2)],
    ["too long", `${TX("a1")}00`],
    ["upper case", TX("A1")],
    ["not hex", "g".repeat(64)],
    ["an explorer address", `${EXPLORER}/transaction/${TX("a1")}`],
    ["empty", ""],
  ])("refuses a Cardano transaction hash that is %s", (_, tx) => {
    refused({ steps: [{ step: "Issue", chain: "cardano", tx }] }, /"Issue" has a "tx" that is not a cardano/);
  });

  it.each([
    ["too short", TX("b2").slice(2)],
    ["upper case", TX("B2")],
    ["with a 0x prefix", `0x${TX("b2")}`],
  ])("refuses a Midnight transaction hash that is %s", (_, tx) => {
    refused(
      { steps: [{ step: "Register", chain: "midnight", tx }] },
      /"Register" has a "tx" that is not a midnight/,
    );
  });

  it.each([
    ["nothing", {}],
    ["a hash and an error text", { tx: TX("a1"), refused: "pledged" }],
    ["a hash and a reason", { tx: TX("a1"), none: "a read" }],
    ["an error text and a reason", { refused: "pledged", none: "a read" }],
  ])("refuses a step with %s", (_, fields) => {
    refused(
      { steps: [{ step: "Issue", chain: "cardano", ...fields }] },
      /exactly one of "tx", "refused" and "none"/,
    );
  });

  it.each([
    ["no steps", { steps: [] }],
    ["a step without a name", { steps: [{ step: " ", chain: "cardano", tx: TX("a1") }] }],
    ["a chain that is not in the demo", { steps: [{ step: "Issue", chain: "mainnet", tx: TX("a1") }] }],
    ["an empty error text", { steps: [{ step: "Transfer", chain: "cardano", refused: " " }] }],
    ["an empty reason", { steps: [{ step: "Check", chain: "midnight", none: "" }] }],
    ["a reason of spaces", { steps: [{ step: "Check", chain: "midnight", none: "  " }] }],
    [
      "a field it does not know in a step",
      { steps: [{ step: "Issue", chain: "cardano", tx: TX("a1"), url: "x" }] },
    ],
    ["a field it does not know", { explorer: "https://example.org" }],
    ["a date that is not a day", { date: "12 December" }],
    ["a day that does not exist", { date: "2026-02-30" }],
    ["a tag with a space", { validators: "validators v1" }],
    ["a tag that could end the code span", { validators: "v1`" }],
    ["no tag", { validators: "" }],
  ])("refuses a run with %s", (_, change) => {
    expect(DemoRunSchema.safeParse({ ...run, ...change }).success).toBe(false);
    expect(() => renderDemoRun({ ...run, ...change }, FILE)).toThrow();
  });

  it("names the file and each fault on its own line", () => {
    const steps = [
      { step: "Issue", chain: "cardano", tx: "abc" },
      { step: "Pledge", chain: "cardano" },
    ];
    expect(() => renderDemoRun({ ...run, steps }, FILE)).toThrow(
      [
        "docs/demo-run.json is not in the expected form:",
        '- steps.0: The step "Issue" has a "tx" that is not a cardano transaction hash in lower-case hex.',
        '- steps.1: The step "Pledge" needs exactly one of "tx", "refused" and "none".',
      ].join("\n"),
    );
    expect(() => renderDemoRun("not an object", FILE)).toThrow(
      /^docs\/demo-run\.json is not in the expected form:\n- the file: /,
    );
  });

  it.each([[false], [0], [""], [[]]])(
    "takes only a missing file for a run that has not happened: %j",
    (json) => {
      expect(() => renderDemoRun(json, FILE)).toThrow(/is not in the expected form/);
    },
  );

  it("refuses a run without a date or without a tag", () => {
    expect(DemoRunSchema.safeParse({ validators: run.validators, steps: run.steps }).success).toBe(false);
    expect(DemoRunSchema.safeParse({ date: run.date, steps: run.steps }).success).toBe(false);
  });
});
