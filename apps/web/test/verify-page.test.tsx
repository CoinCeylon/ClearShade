import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import VerifyTitlePage from "@/app/verify/[titleId]/page";
import { RegistryPanel } from "@/app/verify/registry-panel";
import { TitleSearch } from "@/app/verify/title-search";
import { TitleView } from "@/app/verify/title-view";
import type { PublicDeployments } from "@/lib/chain/deployments";

import * as f from "./chain-fixtures";
import { json, renderApp, seriousViolations, stubApi, stubVisibility } from "./helpers";

const router = { replace: vi.fn(), push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

// What is deployed is a build-time file; each test says what it holds.
const chain = vi.hoisted(() => ({ deployments: undefined as PublicDeployments | undefined }));
vi.mock("@/lib/chain/deployments", () => ({
  get deployments() {
    return chain.deployments;
  },
}));

beforeEach(() => {
  router.push.mockClear();
  chain.deployments = f.DEPLOYED;
  // The history below the summary is read only when it comes into view; here it never does.
  // test/verify-history.test.tsx covers it.
  stubVisibility();
});
afterEach(() => vi.unstubAllGlobals());

const INVALID = "A title ID is 64 hexadecimal characters";

describe("the title search", () => {
  it("refuses an ID that is not 64 hexadecimal characters, without any request", async () => {
    const { fetchStub } = stubApi({});
    renderApp(<TitleSearch />);
    await userEvent.type(screen.getByLabelText("Title ID"), "BL-2026-0412");
    await userEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(screen.getByText(INVALID)).toBeInTheDocument();
    expect(screen.getByLabelText("Title ID")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Title ID")).toHaveAccessibleDescription(INVALID);
    expect(router.push).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("goes to the title's own address, with the ID in one spelling", async () => {
    stubApi({});
    renderApp(<TitleSearch />);
    await userEvent.type(screen.getByLabelText("Title ID"), `  ${f.TITLE_ID.toUpperCase()} `);
    await userEvent.keyboard("{Enter}");
    expect(router.push).toHaveBeenCalledWith(`/verify/${f.TITLE_ID}`);
  });

  it("says the ID is not the bill number, and never asks for one", () => {
    renderApp(<TitleSearch />);
    expect(screen.getByText(/It is not the bill number/)).toBeInTheDocument();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
  });
});

describe("the page for one title", () => {
  it("shows the error for a malformed ID in the address and reads nothing", async () => {
    const { fetchStub } = stubApi({});
    renderApp(await VerifyTitlePage({ params: Promise.resolve({ titleId: "not-a-title" }) }));
    expect(screen.getByText(INVALID)).toBeInTheDocument();
    expect(screen.getByLabelText("Title ID")).toHaveValue("not-a-title");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("reads the title for a well-formed ID, whatever its case", async () => {
    const { calls } = stubApi(f.chainRoutes([f.titleUtxo(), f.registryUtxo()]));
    renderApp(await VerifyTitlePage({ params: Promise.resolve({ titleId: f.TITLE_ID.toUpperCase() }) }));
    expect(await screen.findByRole("heading", { name: "Title" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title ID")).toHaveValue(f.TITLE_ID);
    // Only the chain relay is asked: nothing comes from the platform API.
    expect(calls.map((call) => call.key).sort()).toEqual([
      "GET /api/chain/tip",
      "POST /api/chain/asset_utxos",
    ]);
    expect(calls.every((call) => call.init?.credentials === "omit")).toBe(true);
  });
});

describe("the title view", () => {
  const show = (utxos: unknown[]) => {
    const stub = stubApi(f.chainRoutes(utxos));
    return { ...stub, ...renderApp(<TitleView titleId={f.TITLE_ID} />) };
  };

  it("shows a skeleton while the chain is being read", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => undefined)),
    );
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    expect(screen.getByText("Reading the title from Cardano").closest("[role=status]")).toBeInTheDocument();
  });

  it("shows an active title with its carrier's code, its holder and where the facts came from", async () => {
    const { container } = show([f.titleUtxo(), f.registryUtxo()]);
    const card = await screen.findByRole("region", { name: "Title" });

    expect(within(card).getByText("Active")).toBeInTheDocument();
    expect(within(card).getByText("DEMO")).toBeInTheDocument();
    expect(within(card).getByText(f.CARRIER)).toBeInTheDocument();
    expect(within(card).getByText(f.EXPORTER)).toBeInTheDocument();
    expect(within(card).getByText("Linked to a company only through the platform.")).toBeInTheDocument();
    expect(within(card).getByText("Not pledged")).toBeInTheDocument();
    // "Not pledged" is not "not financed": a loan can be registered on Midnight without a pledge.
    expect(card).toHaveTextContent("This does not show whether a bank has financed the shipment");
    expect(within(card).getByText("Not listed")).toBeInTheDocument();
    expect(within(card).getByText("Public on Cardano")).toBeInTheDocument();
    expect(card).toHaveTextContent(
      new RegExp(`Read from Cardano Preprod through Koios at \\d\\d:\\d\\d:\\d\\d, block ${f.BLOCK}\\.`),
    );
    expect(card).toHaveTextContent("Chain data relayed by ClearShade’s read-only proxy.");
    expect(within(card).getByRole("link", { name: /block explorer/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${"9d".repeat(32)}`,
    );
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("says a title is pledged without naming the lender", async () => {
    show([f.titleUtxo(f.STATUS.pledged), f.registryUtxo()]);
    const card = await screen.findByRole("region", { name: "Title" });
    expect(within(card).getAllByText("Pledged").length).toBeGreaterThan(0);
    expect(
      within(card).getByText("Pledged: the lender is a one-time key and is not named."),
    ).toBeInTheDocument();
    // The lender's key is a registered bank's key in this fixture; the summary still names no bank.
    expect(card).not.toHaveTextContent(/Bank [ABC]\b/);
    expect(within(card).queryByText(/tUSD|30[,.]?000/)).not.toBeInTheDocument();
  });

  it("shows a listing, and a pledge under it when there is one", async () => {
    show([f.titleUtxo(f.STATUS.listedPledgedBank), f.registryUtxo()]);
    const card = await screen.findByRole("region", { name: "Title" });
    expect(within(card).getByText("Listed for sale")).toBeInTheDocument();
    expect(within(card).getByText("Listed for sale to one buyer")).toBeInTheDocument();
    expect(card).toHaveTextContent("Settles when the buyer's bank confirms payment.");
    expect(
      within(card).getByText("Pledged: the lender is a one-time key and is not named."),
    ).toBeInTheDocument();
  });

  it("shows a listing for an atomic swap with no pledge", async () => {
    show([f.titleUtxo(f.STATUS.listedSwap), f.registryUtxo()]);
    const card = await screen.findByRole("region", { name: "Title" });
    expect(card).toHaveTextContent("the title and the payment change hands in one transaction");
    expect(within(card).getByText("Not pledged")).toBeInTheDocument();
  });

  it("keeps the whole datum behind a control that starts closed", async () => {
    show([f.titleUtxo(f.STATUS.pledged), f.registryUtxo()]);
    const summary = await screen.findByText("Raw datum");
    const details = summary.closest("details");
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent(f.CLAIM_COMMITMENT);
    expect(details).toHaveTextContent(`${"9d".repeat(32)}#0`);
  });

  it("marks a carrier that has left the registry", async () => {
    show([f.titleUtxo(), f.registryUtxo([[f.BANK_C, "5a5a"]])]);
    expect(await screen.findByText("No longer in the registry")).toBeInTheDocument();
    expect(screen.getByText(f.CARRIER)).toBeInTheDocument();
  });

  it("does not call the carrier removed when the registry itself could not be read", async () => {
    show([f.titleUtxo()]);
    expect(await screen.findByText(/The registry could not be read/)).toBeInTheDocument();
    expect(screen.queryByText("No longer in the registry")).not.toBeInTheDocument();
  });

  it("says when no title was ever issued with the ID", async () => {
    const { calls } = show([f.registryUtxo()]);
    expect(await screen.findByRole("heading", { name: "No title with this ID" })).toBeInTheDocument();
    expect(screen.getByText(/No title with this ID has been issued on Cardano Preprod/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    // The history is what tells "never issued" from "retired", so it is asked for here.
    expect(calls.map((call) => call.key).sort()).toEqual([
      "GET /api/chain/asset_txs",
      "GET /api/chain/tip",
      "POST /api/chain/asset_utxos",
    ]);
  });

  it("says when the title contract is not deployed, without asking the chain", async () => {
    chain.deployments = f.NOTHING_DEPLOYED;
    const { fetchStub } = stubApi({});
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    expect(
      await screen.findByRole("heading", { name: "Titles are not live on Preprod yet" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "consortium registry" })).toHaveAttribute("href", "/verify");
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each<[string, unknown[]]>([
    ["a token outside the title contract", [f.utxo(f.TITLE_TOKEN, f.OTHER_ADDRESS, f.titleData())]],
    ["a token in two outputs", [f.titleUtxo(), { ...f.titleUtxo(), tx_hash: "ab".repeat(32) }]],
    ["a datum that is not a title", [f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.registryData())]],
    ["an output with no datum", [f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, null)]],
  ])("shows %s as an error, with none of its contents", async (_name, utxos) => {
    show([...utxos, f.registryUtxo()]);
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "This is not a valid ClearShade title" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(f.EXPORTER)).not.toBeInTheDocument();
    expect(screen.queryByText("Active")).not.toBeInTheDocument();
  });

  it("says when the chain could not be reached, and reads again on request", async () => {
    let up = false;
    const { calls } = stubApi({
      "GET /api/chain/tip": () => (up ? f.tipAnswer() : json(502, { title: "Koios could not be reached" })),
      "POST /api/chain/asset_utxos": () =>
        up
          ? json(200, [f.titleUtxo(), f.registryUtxo()])
          : json(502, { title: "Koios could not be reached" }),
    });
    renderApp(<TitleView titleId={f.TITLE_ID} />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not reach Cardano. Try again in a moment.");
    // Nothing is taken from the platform when the chain cannot be read.
    expect(calls.every((call) => call.key.includes("/api/chain/"))).toBe(true);

    up = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("region", { name: "Title" })).toBeInTheDocument();
  });

  it("says when too many requests were made", async () => {
    stubApi({ "GET /api/chain/tip": json(429, {}), "POST /api/chain/asset_utxos": json(429, {}) });
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many chain requests just now");
  });

  it("uses the cached answer until Refresh is pressed", async () => {
    const { calls } = show([f.titleUtxo(), f.registryUtxo()]);
    await screen.findByRole("region", { name: "Title" });
    expect(calls).toHaveLength(2);
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(calls).toHaveLength(4));
  });
});

describe("the registry panel", () => {
  it("shows carrier codes, the number of banks and the admin threshold", async () => {
    stubApi(f.chainRoutes([f.registryUtxo()]));
    const { container } = renderApp(<RegistryPanel />);
    const panel = screen.getByRole("region", { name: "Consortium registry" });

    expect(await within(panel).findByText("DEMO")).toBeInTheDocument();
    expect(within(panel).getByText(f.CARRIER)).toBeInTheDocument();
    expect(within(panel).getByText("2 of 3")).toBeInTheDocument();
    expect(within(panel).getByText("Banks").nextElementSibling).toHaveTextContent(/^2/);
    // Banks are counted, not listed: their keys are not shown.
    expect(within(panel).queryByText(f.LENDER)).not.toBeInTheDocument();
    expect(panel).toHaveTextContent(`block ${f.BLOCK}`);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("says when the registry is not deployed, without asking the chain", async () => {
    chain.deployments = f.NOTHING_DEPLOYED;
    const { fetchStub } = stubApi({});
    renderApp(<RegistryPanel />);
    expect(await screen.findByText("The registry is not live on Preprod yet.")).toBeInTheDocument();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("does not show a registry whose datum cannot be read", async () => {
    stubApi(f.chainRoutes([f.utxo(f.REGISTRY_TOKEN, f.REGISTRY_ADDRESS, f.titleData())]));
    renderApp(<RegistryPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent("not in the form ClearShade expects");
  });

  it("says when the chain could not be reached", async () => {
    stubApi({ "GET /api/chain/tip": json(503, {}), "POST /api/chain/asset_utxos": json(503, {}) });
    renderApp(<RegistryPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not reach Cardano. Try again in a moment.",
    );
  });
});
