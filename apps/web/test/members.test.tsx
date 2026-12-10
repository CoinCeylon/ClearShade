import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { MembersScreen, RegistryView } from "@/app/(portal)/admin/members-screen";
import type { AdminRegistry } from "@/lib/admin/registry";
import { MemberNameSchema } from "@/lib/api/admin";

import {
  ADMIN_1,
  ADMIN_3,
  CHAIN_REGISTRY,
  chainRegistry,
  CONTRACT_ADDRESS,
  LEAF_A,
  MEMBER_NAMES,
  memberNames,
  MIDNIGHT_MEMBERS,
  midnightMembers,
  NEW_KEY,
  NOW,
  registry,
  REGISTRY_TOKEN,
  REGISTRY_UTXO,
} from "./admin-fixtures";
import * as f from "./chain-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

/* The admin's Members page: the registry as Cardano holds it, and the member leaves on Midnight. */

type Routes = Parameters<typeof stubApi>[0];
const base = (more: Routes = {}) =>
  stubApi({
    [CHAIN_REGISTRY]: json(200, chainRegistry()),
    [MEMBER_NAMES]: json(200, memberNames()),
    [MIDNIGHT_MEMBERS]: json(200, midnightMembers()),
    ...more,
  });
const table = async (name: string) => within(await screen.findByRole("table", { name }));
type Queries = Pick<typeof screen, "getByText">;
const rowOf = (inTable: Queries, text: string) => within(inTable.getByText(text).closest("tr")!);

describe("the Cardano registry", () => {
  it("lists the carriers, banks and admins by key, with the threshold", async () => {
    base();
    renderApp(<MembersScreen />);

    const carriers = await table("Carriers in the registry");
    const carrier = rowOf(carriers, "DEMO");
    expect(carrier.getByText(f.CARRIER)).toBeVisible();
    expect(carrier.getByText("Serendib Ocean Lines")).toBeVisible();

    const banks = await table("Banks in the registry");
    expect(rowOf(banks, f.LENDER).getByText("Bank A (Colombo)")).toBeVisible();
    expect(rowOf(banks, f.BANK_C).getByText("Bank C (Hamburg)")).toBeVisible();

    const admins = await table("Admins of the registry");
    expect(admins.getAllByRole("row")).toHaveLength(4);
    expect(rowOf(admins, ADMIN_3).getByText("Admin key 3")).toBeVisible();

    expect(screen.getByText("2 of 3")).toBeVisible();
    expect(screen.getByText(/2 of these 3 keys must sign every change/)).toBeVisible();
    expect(screen.getByText(`${REGISTRY_UTXO.txHash}#0`)).toBeVisible();
  });

  it("says that the stand-in answered for Cardano, and links to no explorer", async () => {
    base();
    renderApp(<MembersScreen />);
    expect(await screen.findByText("Practice mode.")).toBeVisible();
    expect(screen.getByText(/Nothing here was read from Cardano/)).toBeVisible();
    expect(screen.queryByRole("link", { name: /explorer/ })).toBeNull();
  });

  it("marks the names as the platform's, and the keys as Cardano's", async () => {
    base();
    renderApp(<MembersScreen />);
    const carriers = await table("Carriers in the registry");
    expect(carriers.getByRole("columnheader", { name: "Organisation (off-chain)" })).toBeVisible();
    expect(screen.getAllByText("Public on Cardano").length).toBeGreaterThan(0);
    expect(screen.getByText("Off-chain")).toBeVisible();
  });

  it("says so when the platform has no name for a key, and takes no name of another kind", async () => {
    base({
      [CHAIN_REGISTRY]: json(200, chainRegistry(registry({ banks: [f.LENDER, NEW_KEY] }))),
      [MEMBER_NAMES]: json(200, {
        items: [
          ...memberNames().items,
          // The same key named as a carrier is not a name for the bank.
          { keyHash: NEW_KEY, kind: "carrier", name: "Not this one" },
        ],
      }),
    });
    renderApp(<MembersScreen />);
    const banks = await table("Banks in the registry");
    expect(rowOf(banks, NEW_KEY).getByText("Not named by the platform")).toBeVisible();
    expect(screen.queryByText("Not this one")).toBeNull();
  });

  it("shows the keys in full when the names cannot be loaded", async () => {
    base({ [MEMBER_NAMES]: problem(500, "internal") });
    renderApp(<MembersScreen />);
    const admins = await table("Admins of the registry");
    expect(admins.getByText(ADMIN_1)).toBeVisible();
    expect(await screen.findByText(/names could not be loaded from the platform/)).toBeVisible();
    expect(rowOf(admins, ADMIN_1).getByText("Not named by the platform")).toBeVisible();
  });

  it("writes a name as plain text, whatever it holds", async () => {
    const name = '<img src=x onerror="alert(1)">';
    base({
      [MEMBER_NAMES]: json(200, { items: [{ keyHash: f.CARRIER, kind: "carrier", name }] }),
    });
    const { container } = renderApp(<MembersScreen />);
    expect(await screen.findByText(name)).toBeVisible();
    expect(container.querySelector("img[onerror], img[src=x]")).toBeNull();
  });

  it("says that no title can be issued while no carrier is listed", async () => {
    base({ [CHAIN_REGISTRY]: json(200, chainRegistry(registry({ carriers: [], banks: [] }))) });
    renderApp(<MembersScreen />);
    expect(await screen.findByText(/No carrier is in the registry/)).toBeVisible();
    expect(screen.getByText("No bank is in the registry.")).toBeVisible();
    expect(screen.queryByRole("table", { name: "Carriers in the registry" })).toBeNull();
  });

  it("treats a missing registry as an error, not as an empty list", async () => {
    base({ [CHAIN_REGISTRY]: problem(404, "not-found") });
    renderApp(<MembersScreen />);
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "Registry not found: check deployments" }),
    ).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows nothing of a registry that is not held as one", async () => {
    base({ [CHAIN_REGISTRY]: json(200, { ...chainRegistry(), datum: "d87980" }) });
    renderApp(<MembersScreen />);
    expect(
      await screen.findByRole("heading", { name: "The registry on Cardano cannot be trusted" }),
    ).toBeVisible();
    expect(screen.queryByText(f.CARRIER)).toBeNull();
  });

  it("says when the chain could not be read, and reads it again when asked", async () => {
    let down = true;
    base({
      [CHAIN_REGISTRY]: () => (down ? problem(503, "unavailable") : json(200, chainRegistry())),
    });
    renderApp(<MembersScreen />);
    expect(await screen.findByRole("heading", { name: "The chain could not be read" })).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table", { name: "Carriers in the registry" })).toBeVisible();
  });

  it("links to the output's transaction, and says where it was read, for a registry read from Cardano", () => {
    const read: AdminRegistry = {
      source: "cardano",
      token: REGISTRY_TOKEN,
      utxo: REGISTRY_UTXO,
      datum: registry(),
      chain: { blockHeight: 5_508_921, readAt: NOW },
    };
    renderApp(
      <RegistryView
        registry={read}
        names={memberNames().items.map((item) => MemberNameSchema.parse(item))}
        namesFailed={false}
        refreshing={false}
      />,
    );
    expect(screen.getByRole("link", { name: "See its transaction on the explorer" })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${REGISTRY_UTXO.txHash}`,
    );
    expect(screen.getByText(/Read from Cardano Preprod through Koios/)).toBeVisible();
    expect(screen.queryByText("Practice mode.")).toBeNull();
  });

  it("has no serious accessibility problem", async () => {
    base();
    const { container } = renderApp(<MembersScreen />);
    await table("Admins of the registry");
    expect(await seriousViolations(container)).toEqual([]);
  });
});

describe("the Midnight members", () => {
  const open = async () => {
    renderApp(<MembersScreen />);
    await userEvent.click(await screen.findByRole("tab", { name: "Midnight members" }));
  };

  it("lists the leaves with the contract address, and marks a removed member", async () => {
    base();
    await open();
    const leaves = await table("Member leaves on Midnight");
    expect(leaves.getAllByRole("row")).toHaveLength(4);
    expect(rowOf(leaves, LEAF_A).getByText("Member")).toBeVisible();
    expect(rowOf(leaves, "0".repeat(64)).getByText("Removed")).toBeVisible();
    expect(screen.getByText(CONTRACT_ADDRESS)).toBeVisible();
    expect(screen.getByText(/2 of 3 leaves are current members/)).toBeVisible();
    expect(screen.getByText(/block/)).toHaveTextContent("network preview, block 412345");
  });

  it("offers no way to add or remove a member, and says why", async () => {
    base();
    await open();
    expect(await screen.findByText("Read-only here.")).toBeVisible();
    expect(screen.getByText(/never reaches this app or the platform/)).toBeVisible();
    const panel = screen.getByRole("tabpanel");
    expect(
      within(panel)
        .queryAllByRole("button")
        .filter((button) => !/^Copy/.test(button.getAttribute("aria-label") ?? "")),
    ).toEqual([]);
    expect(within(panel).queryByRole("textbox")).toBeNull();
  });

  it("says when no member has been added", async () => {
    base({ [MIDNIGHT_MEMBERS]: json(200, midnightMembers({ leaves: [] })) });
    await open();
    expect(await screen.findByRole("heading", { name: "No member has been added yet" })).toBeVisible();
    expect(screen.queryByRole("table", { name: "Member leaves on Midnight" })).toBeNull();
  });

  it("counts one leaf as one", async () => {
    base({
      [MIDNIGHT_MEMBERS]: json(
        200,
        midnightMembers({ leaves: [{ index: 0, leafHash: LEAF_A, removed: false }] }),
      ),
    });
    await open();
    expect(await screen.findByText(/1 of 1 leaf is a current member\./)).toBeVisible();
  });

  it("says when the members cannot be loaded, and loads them again when asked", async () => {
    let down = true;
    base({
      [MIDNIGHT_MEMBERS]: () => (down ? problem(503, "unavailable") : json(200, midnightMembers())),
    });
    await open();
    expect(
      await screen.findByRole("heading", { name: "The Midnight members could not be loaded" }),
    ).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table", { name: "Member leaves on Midnight" })).toBeVisible();
  });

  it("does not read Midnight until its tab is opened", async () => {
    const { calls } = base();
    renderApp(<MembersScreen />);
    await table("Carriers in the registry");
    expect(calls.some((call) => call.key === MIDNIGHT_MEMBERS)).toBe(false);
  });

  it("has no serious accessibility problem", async () => {
    base();
    renderApp(<MembersScreen />);
    await userEvent.click(await screen.findByRole("tab", { name: "Midnight members" }));
    await table("Member leaves on Midnight");
    expect(await seriousViolations(document.body)).toEqual([]);
  });
});
