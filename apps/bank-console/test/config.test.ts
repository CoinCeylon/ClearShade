import { consoleConfigFromEnv, ConsoleConfigSchema as NodeSchema } from "@clearshade/bank-node/console-host";
import { describe, expect, it } from "vitest";

import { ConsoleConfigSchema, fetchConfig } from "../src/config";
import { currentItem, homeFor, landingFor, navFor } from "../src/nav";

import { BANK_A, json, stubNode } from "./helpers";

describe("the console's configuration", () => {
  it.each([
    ["bank-a", "Bank A (Colombo)", "lender"],
    ["bank-b", "Bank B (Colombo)", "lender"],
    ["bank-c", "Bank C (Hamburg)", "importer-bank"],
    ["bank-c", "Bank C (Hamburg)", "lender,importer-bank"],
  ])("accepts what the node makes for %s (%s, %s)", (id, name, roles) => {
    const fromNode = consoleConfigFromEnv({ BANK_ID: id, BANK_DISPLAY_NAME: name, BANK_ROLES: roles });
    expect(ConsoleConfigSchema.parse(JSON.parse(JSON.stringify(fromNode)))).toEqual(fromNode);
  });

  // The console checks the answer again: it does not take the node's word for a colour or a link.
  it.each([
    ["a theme that is not one of the three", { theme: "bank-z" }],
    ["a colour in place of a theme", { theme: "#c2341c" }],
    ["a theme that carries markup", { theme: 'bank-a"><script>' }],
    ["an unknown role", { roles: ["lender", "admin"] }],
    ["no roles", { roles: [] }],
    ["an empty name", { displayName: "  " }],
    ["a network that is not a test network", { networks: { cardano: "mainnet", midnight: "preview" } }],
    [
      "an explorer link that is not https",
      { explorers: { ...BANK_A.explorers, cardanoTx: "http://x.example/{hash}" } },
    ],
    [
      "an explorer link that runs script",
      { explorers: { ...BANK_A.explorers, midnightTx: "javascript:alert(1)//{hash}" } },
    ],
    [
      "an explorer link without {hash}",
      { explorers: { ...BANK_A.explorers, cardanoTx: "https://x.example/tx" } },
    ],
  ])("refuses %s, as the node does", (_, change) => {
    const config = { ...BANK_A, ...change };
    expect(ConsoleConfigSchema.safeParse(config).success).toBe(false);
    expect(NodeSchema.safeParse(config).success).toBe(false);
  });

  it("reads the configuration from its own node", async () => {
    const { calls } = stubNode({ "GET /api/config": json(200, BANK_A) });
    await expect(fetchConfig()).resolves.toEqual(BANK_A);
    expect(calls.map((call) => call.url)).toEqual(["/api/config"]);
  });

  it("rejects an answer that does not fit", async () => {
    stubNode({ "GET /api/config": json(200, { ...BANK_A, theme: "red" }) });
    await expect(fetchConfig()).rejects.toThrow();
  });
});

describe("the menu", () => {
  it("gives a lender the six pages named in issue #36, and the shipment check", () => {
    expect(navFor(["lender"]).map((item) => item.label)).toEqual([
      "Inbox",
      "Check a shipment",
      "Portfolio",
      "Listings",
      "Mode A releases",
      "Claims",
      "Alerts",
    ]);
    expect(homeFor(["lender"])).toBe("/inbox");
  });

  it("gives an importer's bank only the release page", () => {
    expect(navFor(["importer-bank"]).map((item) => item.label)).toEqual(["Mode A releases"]);
    expect(homeFor(["importer-bank"])).toBe("/releases");
  });

  it("gives a bank with both roles each page once", () => {
    expect(navFor(["importer-bank", "lender"])).toHaveLength(7);
  });

  it("marks the page that an address is under", () => {
    expect(currentItem(["lender"], "/inbox/8f2c")?.label).toBe("Inbox");
    expect(currentItem(["lender"], "/inboxes")).toBeUndefined();
    expect(currentItem(["importer-bank"], "/inbox")).toBeUndefined();
  });

  it("goes back to the page asked for after sign-in, when this bank has it", () => {
    expect(landingFor(["lender"], "/claims")).toBe("/claims");
    expect(landingFor(["lender"], "/inbox/8f2c?tab=checks")).toBe("/inbox/8f2c?tab=checks");
  });

  // `next` comes from the address bar, so someone can set it in a link they send.
  it.each([
    null,
    "",
    "https://evil.example/claims",
    "//evil.example/claims",
    "/\\evil.example",
    "javascript:alert(1)",
    "/nothing-here",
    "/sign-in",
  ])("goes home when asked for %s", (next) => {
    expect(landingFor(["lender"], next)).toBe("/inbox");
  });

  it("goes home when the page asked for belongs to another kind of bank", () => {
    expect(landingFor(["importer-bank"], "/claims")).toBe("/releases");
  });
});
