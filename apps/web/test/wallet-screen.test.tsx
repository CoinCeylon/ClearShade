import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { WalletScreen } from "@/app/(portal)/importer/wallet-screen";
import type { PublicDeployments } from "@/lib/chain/deployments";
import { REMEMBERED_WALLET, WalletProvider } from "@/lib/wallet/provider";
import { WalletError } from "@/lib/wallet/types";

import {
  MAINNET_ADDRESS,
  OTHER_ADDRESS,
  OTHER_PAYMENT_KEY,
  PAYMENT_KEY,
  SCRIPT_ADDRESS,
  TEST_ADDRESS,
  TX_A,
} from "./fake-cip30";
import { fakeConnector, fakeHandle, knownTx, type FakeHandle } from "./fake-connector";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

/* The importer's wallet page, with a fake wallet in place of the extension and of Mesh. */

const DEPOSIT = { policyId: "ab".repeat(28), assetName: "745553442d44" };
const chain = vi.hoisted((): { deployments: PublicDeployments } => ({
  deployments: { network: "preprod", registry: null, title: null, deposit: null },
}));
vi.mock("@/lib/chain/deployments", () => ({
  get deployments() {
    return chain.deployments;
  },
}));

const ORGANISATION = { id: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" };
const session = (demoMode = true) =>
  json(200, {
    user: { id: "demo-importer", name: "Jonas Weber", email: "jonas@hanse-tea.example" },
    organisation: ORGANISATION,
    role: "importer",
    csrfToken: "csrf-1",
    demoMode,
  });
const NONCE = "0123456789abcdef0123456789abcdef";
const LINKED_HERE = { keyHash: PAYMENT_KEY, address: TEST_ADDRESS, linkedAt: "2026-12-09T10:00:00.000Z" };

const TX_INFO = "POST /api/chain/tx_info";
const base = (routes: Parameters<typeof stubApi>[0] = {}) =>
  stubApi({
    "GET /v1/auth/session": session(),
    [TX_INFO]: json(200, [knownTx(TX_A)]),
    "GET /v1/me/wallet": json(200, { wallet: null }),
    ...routes,
  });

function show(wallets: Record<string, FakeHandle>) {
  const fake = fakeConnector(wallets);
  const view = renderApp(
    <WalletProvider connector={fake.connector}>
      <WalletScreen />
    </WalletProvider>,
  );
  return { ...fake, ...view };
}

async function connect(name = "Lace") {
  await userEvent.click(
    await screen.findByRole("button", { name: new RegExp(`^(Connect|Reconnect)\\s*${name}$`) }),
  );
}

const section = (name: string) => screen.getByRole("region", { name });
/** Lets a waiting wallet answer, and lets the page take the answer in. */
const release = (answer: () => void) =>
  act(async () => {
    answer();
    await Promise.resolve();
  });
const keysOf = (calls: { key: string }[]) => calls.map((call) => call.key);

beforeEach(() => {
  window.localStorage.clear();
  chain.deployments = { network: "preprod", registry: null, title: null, deposit: null };
});

describe("before a wallet is connected", () => {
  it("says to install Lace or Eternl when the browser has no wallet, and can look again", async () => {
    const lace = fakeHandle();
    const wallets: Record<string, FakeHandle> = {};
    base();
    const { installed } = show(wallets);

    expect(await screen.findByRole("heading", { name: "Install Lace or Eternl" })).toBeVisible();
    expect(screen.getByRole("link", { name: /^Lace/ })).toHaveAttribute("href", "https://www.lace.io/");
    expect(screen.getByRole("link", { name: /^Eternl/ })).toHaveAttribute("href", "https://eternl.io/");
    for (const link of screen.getAllByRole("link")) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link.getAttribute("rel")).toContain("noopener");
    }
    expect(screen.queryByRole("button", { name: /^Connect/ })).toBeNull();

    // The user installs the extension, then asks the page to look again.
    wallets.lace = lace;
    const before = installed.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Look again" }));
    expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(installed.mock.calls.length).toBeGreaterThan(before);
  });

  it("finds an extension that adds itself a moment after the page loads", async () => {
    const wallets: Record<string, FakeHandle> = {};
    base();
    show(wallets);
    expect(await screen.findByRole("heading", { name: "Install Lace or Eternl" })).toBeVisible();

    wallets.eternl = fakeHandle({ name: "Eternl" });
    expect(
      await screen.findByRole("button", { name: /^Connect\s*Eternl$/ }, { timeout: 4000 }),
    ).toBeVisible();
  });

  it("lists each wallet with its name and picture, and says the keys stay in the wallet", async () => {
    base();
    const { container } = show({
      lace: fakeHandle({ name: "Lace" }),
      eternl: fakeHandle({ name: "Eternl", icon: undefined }),
    });

    expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Connect\s*Eternl$/ })).toBeVisible();
    // One picture: Eternl gave none that may be drawn.
    const pictures = section("Connect a wallet").querySelectorAll("img");
    expect(pictures).toHaveLength(1);
    expect(pictures[0]).toHaveAttribute("src", expect.stringMatching(/^data:image\//));
    expect(pictures[0]).toHaveAttribute("alt", "");

    expect(screen.getByText(/ClearShade never asks for a seed phrase or a private key/)).toBeVisible();
    expect(screen.getAllByText("Public on Cardano").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Reconnect/)).toBeNull();
    // Nothing is asked of a wallet before the user chooses it.
    expect(container.querySelector("input")).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("asks the wallet for nothing until the user chooses it", async () => {
    const lace = fakeHandle();
    const { calls } = base();
    const { enable } = show({ lace });
    await screen.findByRole("button", { name: /^Connect\s*Lace$/ });

    expect(enable).not.toHaveBeenCalled();
    expect(lace.handle.changeAddress).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(TX_INFO);
    expect(keysOf(calls)).not.toContain("GET /v1/me/wallet");
  });

  it("shows that it is waiting while the wallet asks the user", async () => {
    const lace = fakeHandle();
    base();
    const { enable } = show({ lace, eternl: fakeHandle({ name: "Eternl" }) });
    let allow!: () => void;
    enable.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          allow = () => resolve(lace.handle);
        }),
    );

    await connect();
    expect(await screen.findByText(/Waiting for Lace\. Approve the request in the wallet/)).toBeVisible();
    expect(screen.getByRole("button", { name: /Connect\s*Lace/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Connect\s*Eternl/ })).toBeDisabled();

    await release(allow);
    expect(await screen.findByRole("heading", { name: "Your wallet" })).toBeVisible();
  });
});

describe("a wallet that cannot be connected", () => {
  it.each([
    [
      "the user refuses access",
      () => fakeHandle({ enableError: new WalletError("refused") }),
      "The wallet did not give access.",
      /connection request in Lace was declined/,
    ],
    [
      "the wallet is on mainnet",
      () => fakeHandle({ networkId: 1, address: MAINNET_ADDRESS }),
      "This wallet is on mainnet.",
      /a mainnet wallet is refused\. In Lace, switch the network to Preprod/,
    ],
    [
      "a script controls the address",
      () => fakeHandle({ address: SCRIPT_ADDRESS }),
      "This wallet's address cannot be used.",
      /Use an ordinary Lace account/,
    ],
    [
      "the wallet is locked",
      () => {
        const lace = fakeHandle();
        lace.state.locked = true;
        return lace;
      },
      "The wallet did not answer.",
      /Open Lace, unlock it, and try again/,
    ],
  ])("when %s: says so, connects nothing and remembers nothing", async (_name, wallet, title, message) => {
    base();
    show({ lace: wallet() });
    await connect();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(title);
    expect(alert).toHaveTextContent(message);
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Balance" })).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_WALLET)).toBeNull();
    // The list stays, so another wallet can be chosen.
    expect(screen.getByRole("button", { name: /^Connect\s*Lace$/ })).toBeEnabled();
  });

  it("a Preview wallet gets the switch-to-Preprod message and a link to the faucet", async () => {
    base({ [TX_INFO]: json(200, []) });
    show({ lace: fakeHandle() });
    await connect();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Switch your wallet to Preprod and fund it from the Preprod faucet.");
    expect(alert).toHaveTextContent(/another test network, such as Preview, or it is empty/);
    expect(within(alert).getByRole("link", { name: /Cardano Preprod faucet/ })).toHaveAttribute(
      "href",
      "https://docs.cardano.org/cardano-testnets/tools/faucet",
    );
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
  });

  it("stays unconnected when Preprod cannot be asked, and connects on a second try", async () => {
    let up = false;
    base({ [TX_INFO]: () => (up ? json(200, [knownTx(TX_A)]) : json(502, {})) });
    const { enable } = show({ lace: fakeHandle() });
    await connect();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The wallet's network could not be checked.");
    expect(alert).toHaveTextContent(/Nothing is wrong with the wallet/);
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
    expect(within(alert).queryByRole("link")).toBeNull();

    up = true;
    await userEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("heading", { name: "Your wallet" })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(enable).toHaveBeenCalledTimes(2);
  });

  it("offers no retry for an address that cannot be used", async () => {
    base();
    show({ lace: fakeHandle({ address: SCRIPT_ADDRESS }) });
    await connect();
    const alert = await screen.findByRole("alert");
    expect(within(alert).queryByRole("button")).toBeNull();
  });
});

describe("a connected wallet", () => {
  it("shows the network, the address and the key hash, each public, with a way to copy them", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    base();
    const { container } = show({ lace: fakeHandle() });
    await connect();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    const wallet = await screen.findByRole("region", { name: "Your wallet" });
    expect(within(wallet).getByText("Lace", { ignore: ".sr-only" })).toBeVisible();
    expect(within(wallet).getByText("Cardano Preprod")).toBeVisible();
    expect(within(wallet).getByText(/Confirmed with Preprod itself/)).toBeVisible();
    expect(within(wallet).getByText(TEST_ADDRESS)).toBeVisible();
    expect(within(wallet).getByText(PAYMENT_KEY)).toBeVisible();
    expect(within(wallet).getByText("Public on Cardano")).toBeVisible();
    expect(within(wallet).getByText(/Give this key hash to a seller/)).toBeVisible();

    await userEvent.click(within(wallet).getByRole("button", { name: "Copy address" }));
    expect(writeText).toHaveBeenLastCalledWith(TEST_ADDRESS);
    await userEvent.click(within(wallet).getByRole("button", { name: "Copy payment key hash" }));
    expect(writeText).toHaveBeenLastCalledWith(PAYMENT_KEY);

    // The list of wallets is gone while one is connected.
    expect(screen.queryByRole("heading", { name: "Connect a wallet" })).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("keeps the wallet's name for next time, and nothing else", async () => {
    base();
    show({ lace: fakeHandle() });
    await connect();
    await screen.findByRole("region", { name: "Your wallet" });
    await screen.findByText("200.00 ADA");

    expect({ ...window.localStorage }).toEqual({ [REMEMBERED_WALLET]: "lace" });
    expect({ ...window.sessionStorage }).toEqual({});
    const stored = JSON.stringify({ ...window.localStorage });
    for (const secretOrIdentity of [TEST_ADDRESS, PAYMENT_KEY, "200000000"])
      expect(stored).not.toContain(secretOrIdentity);
  });

  it("offers the wallet connected last time first, as a reconnect, and does not connect by itself", async () => {
    window.localStorage.setItem(REMEMBERED_WALLET, "eternl");
    base();
    const { enable } = show({ lace: fakeHandle(), eternl: fakeHandle({ name: "Eternl" }) });

    const reconnect = await screen.findByRole("button", { name: /^Reconnect\s*Eternl$/ });
    const buttons = screen.getAllByRole("button", { name: /^(Connect|Reconnect)/ });
    expect(buttons[0]).toBe(reconnect);
    expect(screen.getByText("Connected last time")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(enable).not.toHaveBeenCalled();

    await userEvent.click(reconnect);
    expect(await screen.findByRole("region", { name: "Your wallet" })).toBeVisible();
    expect(enable).toHaveBeenCalledExactlyOnceWith("eternl");
  });

  it.each([
    ["a wallet that is no longer installed", "nami"],
    ["a value that is not a wallet name", "<img src=x onerror=alert(1)>"],
    ["a very long value", "a".repeat(200)],
  ])("ignores a remembered name that is %s", async (_name, value) => {
    window.localStorage.setItem(REMEMBERED_WALLET, value);
    base();
    show({ lace: fakeHandle() });
    expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(screen.queryByText(/Reconnect|Connected last time/)).toBeNull();
  });

  it("does not remember a wallet whose name could be anything, and still connects it", async () => {
    const id = "odd wallet <1>";
    base();
    show({ [id]: fakeHandle({ name: "Odd" }) });
    await connect("Odd");
    expect(await screen.findByRole("region", { name: "Your wallet" })).toBeVisible();
    expect({ ...window.localStorage }).toEqual({});
  });

  it("does not take such a name from storage either, even for a wallet that is installed", async () => {
    const id = "odd wallet <1>";
    window.localStorage.setItem(REMEMBERED_WALLET, id);
    base();
    show({ [id]: fakeHandle({ name: "Odd" }) });
    expect(await screen.findByRole("button", { name: /^Connect\s*Odd$/ })).toBeVisible();
    expect(screen.queryByText(/Reconnect|Connected last time/)).toBeNull();
  });

  it("says the wallet did not answer when connecting fails in a way no rule foresaw", async () => {
    const lace = fakeHandle();
    lace.handle.paymentKeyHash.mockImplementation(() => {
      throw new TypeError("not a function");
    });
    base();
    show({ lace });
    await connect();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The wallet did not answer. Open Lace, unlock it, and try again.");
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
  });

  it("works when the browser has storage switched off", async () => {
    const refuse = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(refuse);
    base();
    show({ lace: fakeHandle() });
    try {
      await connect();
      expect(await screen.findByRole("region", { name: "Your wallet" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: /^Disconnect\s*Lace$/ }));
      expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("disconnect forgets the wallet here and says the extension keeps its permission", async () => {
    base();
    show({ lace: fakeHandle() });
    await connect();
    const wallet = await screen.findByRole("region", { name: "Your wallet" });
    expect(within(wallet).getByText(/Lace keeps this site in its list of connected sites/)).toBeVisible();

    await userEvent.click(within(wallet).getByRole("button", { name: /^Disconnect\s*Lace$/ }));

    expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
    expect(screen.queryByText(TEST_ADDRESS)).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_WALLET)).toBeNull();
    expect(screen.queryByText(/Reconnect|Connected last time/)).toBeNull();
  });
});

describe("when the user changes account or network in the wallet", () => {
  it("takes over the new address when the window gets focus again, and says so", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);
    expect(screen.queryByText(/switched to another address/)).toBeNull();

    lace.state.address = OTHER_ADDRESS;
    fireEvent.focus(window);

    expect(await screen.findByText(OTHER_ADDRESS)).toBeVisible();
    expect(screen.getByText(OTHER_PAYMENT_KEY)).toBeVisible();
    expect(screen.queryByText(TEST_ADDRESS)).toBeNull();
    const notice = screen.getByText(/The wallet switched to another address/).closest("div")!;
    expect(notice).toHaveTextContent(/Offers addressed to the old key are not offers to this one/);

    await userEvent.click(within(section("Your wallet")).getByRole("button", { name: "Understood" }));
    expect(screen.queryByText(/The wallet switched to another address/)).toBeNull();
    expect(screen.getByText(OTHER_ADDRESS)).toBeVisible();
  });

  it("says nothing when the address is the same", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);
    const reads = lace.handle.changeAddress.mock.calls.length;

    fireEvent.focus(window);
    await waitFor(() => expect(lace.handle.changeAddress.mock.calls.length).toBeGreaterThan(reads));
    expect(screen.queryByText(/switched to another address/)).toBeNull();
    expect(screen.getByText(TEST_ADDRESS)).toBeVisible();
  });

  it("ends the connection when the wallet has moved to mainnet", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);

    lace.state.networkId = 1;
    lace.state.address = MAINNET_ADDRESS;
    fireEvent.focus(window);

    expect(await screen.findByRole("alert")).toHaveTextContent("This wallet is on mainnet.");
    expect(screen.queryByRole("heading", { name: "Your wallet" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Balance" })).toBeNull();
    expect(screen.queryByText(MAINNET_ADDRESS)).toBeNull();
  });

  it("a wallet connected again starts without the notice about an earlier switch", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);

    // The user switches account, then network: the connection ends with the notice still up.
    lace.state.address = OTHER_ADDRESS;
    fireEvent.focus(window);
    await screen.findByText(/The wallet switched to another address/);
    lace.state.networkId = 1;
    fireEvent.focus(window);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This wallet is on mainnet.");

    // Back on Preprod, connected again: this is the address the page starts with, not a switch.
    lace.state.networkId = 0;
    await userEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    expect(await screen.findByText(OTHER_ADDRESS)).toBeVisible();
    expect(screen.queryByText(/The wallet switched to another address/)).toBeNull();
  });

  it("finds a wallet installed in another tab when the window gets focus again", async () => {
    const wallets: Record<string, FakeHandle> = {};
    base();
    const { installed } = show(wallets);
    await screen.findByRole("heading", { name: "Install Lace or Eternl" });
    // Past the looks the page takes by itself just after it loads.
    await waitFor(() => expect(installed.mock.calls.length).toBeGreaterThanOrEqual(3), { timeout: 4000 });

    wallets.lace = fakeHandle();
    fireEvent.focus(window);
    expect(await screen.findByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
  });

  it("stays connected while the wallet is only locked", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);
    const reads = lace.handle.networkId.mock.calls.length;

    lace.state.locked = true;
    fireEvent.focus(window);
    await waitFor(() => expect(lace.handle.networkId.mock.calls.length).toBeGreaterThan(reads));

    expect(screen.getByText(TEST_ADDRESS)).toBeVisible();
    expect(screen.getByRole("heading", { name: "Your wallet" })).toBeVisible();
  });

  it("a read that was under way when the user disconnected does not bring the wallet back", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await screen.findByText(TEST_ADDRESS);

    let answer!: () => void;
    lace.handle.networkId.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(0);
        }),
    );
    lace.state.address = OTHER_ADDRESS;
    fireEvent.focus(window);
    await userEvent.click(screen.getByRole("button", { name: /^Disconnect\s*Lace$/ }));
    await screen.findByRole("button", { name: /^Connect\s*Lace$/ });
    await release(answer);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(screen.getByRole("button", { name: /^Connect\s*Lace$/ })).toBeVisible();
    expect(screen.queryByText(OTHER_ADDRESS)).toBeNull();
    expect(screen.queryByText(/switched to another address/)).toBeNull();
  });

  it("does not read the wallet on focus once it is disconnected", async () => {
    const lace = fakeHandle();
    base();
    show({ lace });
    await connect();
    await userEvent.click(await screen.findByRole("button", { name: /^Disconnect\s*Lace$/ }));
    await screen.findByRole("button", { name: /^Connect\s*Lace$/ });
    const reads = lace.handle.networkId.mock.calls.length;

    fireEvent.focus(window);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(lace.handle.networkId.mock.calls.length).toBe(reads);
  });
});

describe("the balance", () => {
  it("shows a waiting state, then test ADA from the wallet; tUSD-D is not counted before it is deployed", async () => {
    const lace = fakeHandle({ assets: [{ unit: "lovelace", quantity: "1204500000" }] });
    let answer!: () => void;
    lace.handle.balance.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(lace.state.assets);
        }),
    );
    base();
    show({ lace });
    await connect();

    const balance = await screen.findByRole("region", { name: "Balance" });
    expect(within(balance).getByRole("status")).toHaveTextContent("Reading the balance from the wallet");
    await release(answer);

    expect(await within(balance).findByText("1,204.50 ADA")).toBeVisible();
    expect(within(balance).getByText(/tUSD-D is not deployed on Preprod yet/)).toBeVisible();
    expect(within(balance).queryByText(/\d tUSD-D$/)).toBeNull();
    expect(within(balance).getByText("Public on Cardano")).toBeVisible();
    expect(within(balance).queryByText(/little test ADA/)).toBeNull();
  });

  it("counts the deployment's tUSD-D and no look-alike token", async () => {
    chain.deployments = { network: "preprod", registry: null, title: null, deposit: DEPOSIT };
    const lace = fakeHandle({
      assets: [
        { unit: "lovelace", quantity: "50000000" },
        { unit: `${DEPOSIT.policyId}${DEPOSIT.assetName}`, quantity: "50000" },
        { unit: `${"cd".repeat(28)}${DEPOSIT.assetName}`, quantity: "999999" },
      ],
    });
    base();
    show({ lace });
    await connect();

    const balance = await screen.findByRole("region", { name: "Balance" });
    expect(await within(balance).findByText("50,000 tUSD-D")).toBeVisible();
    expect(within(balance).getByText("50.00 ADA")).toBeVisible();
    expect(
      within(balance).getByText(/test stablecoin of this demonstration\. It has no value/),
    ).toBeVisible();
    expect(within(balance).queryByText(/not deployed/)).toBeNull();
  });

  it("shows zero tUSD-D for a wallet that holds none", async () => {
    chain.deployments = { network: "preprod", registry: null, title: null, deposit: DEPOSIT };
    base();
    show({ lace: fakeHandle() });
    await connect();
    expect(
      await within(await screen.findByRole("region", { name: "Balance" })).findByText("0 tUSD-D"),
    ).toBeVisible();
  });

  it.each([
    ["4999999", true],
    ["5000000", false],
  ])("with %s lovelace, the hint about test ADA is shown: %s", async (quantity, shown) => {
    base();
    show({ lace: fakeHandle({ assets: [{ unit: "lovelace", quantity }] }) });
    await connect();
    const balance = await screen.findByRole("region", { name: "Balance" });
    await within(balance).findByText(/^[\d.,]+ ADA$/);

    const hint = within(balance).queryByText(/This wallet has little test ADA/);
    if (shown) {
      expect(hint).toBeVisible();
      expect(within(balance).getByRole("link", { name: /Cardano Preprod faucet/ })).toBeVisible();
    } else expect(hint).toBeNull();
  });

  it("says when the wallet does not give its balance, and reads it again on request", async () => {
    const lace = fakeHandle();
    lace.handle.balance.mockRejectedValueOnce(new WalletError("failed"));
    base();
    show({ lace });
    await connect();

    const balance = await screen.findByRole("region", { name: "Balance" });
    const alert = await within(balance).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The wallet did not give its balance. Open Lace, unlock it, and try again.",
    );
    // The rest of the page still works.
    expect(screen.getByText(TEST_ADDRESS)).toBeVisible();

    await userEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    expect(await within(balance).findByText("200.00 ADA")).toBeVisible();
    expect(within(balance).queryByRole("alert")).toBeNull();
  });

  it("reads the new address's balance after the wallet switches account", async () => {
    const lace = fakeHandle({ assets: [{ unit: "lovelace", quantity: "200000000" }] });
    base();
    show({ lace });
    await connect();
    await screen.findByText("200.00 ADA");

    lace.state.address = OTHER_ADDRESS;
    lace.state.assets = [{ unit: "lovelace", quantity: "7000000" }];
    fireEvent.focus(window);

    expect(await screen.findByText("7.00 ADA")).toBeVisible();
    expect(screen.queryByText("200.00 ADA")).toBeNull();
  });
});

describe("test tUSD-D in demo mode", () => {
  const BUTTON = "Request test tUSD-D from Bank C (Hamburg)";

  it("is not offered outside demo mode", async () => {
    base({ "GET /v1/auth/session": session(false) });
    show({ lace: fakeHandle() });
    await connect();
    await screen.findByText("200.00 ADA");
    expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
    expect(screen.queryByText(/Demo mode only/)).toBeNull();
  });

  it("asks the platform once, for the wallet's address, and says what happens next", async () => {
    const { calls } = base({
      "POST /v1/demo/tusd-requests": json(202, { requestId: "req-1", status: "requested" }),
    });
    show({ lace: fakeHandle() });
    await connect();

    const button = await screen.findByRole("button", { name: BUTTON });
    expect(screen.getByText(/Demo mode only\. Your bank mints test tUSD-D/)).toBeVisible();
    await userEvent.click(button);

    const notice = await screen.findByText("Requested.");
    expect(notice.closest("[role=status]")).toHaveTextContent(
      /Bank C \(Hamburg\) has been asked to mint to this address\. The balance above changes once/,
    );
    expect(button).toBeDisabled();

    const sent = calls.filter((call) => call.key === "POST /v1/demo/tusd-requests");
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.init?.body as string)).toEqual({ address: TEST_ADDRESS });
    const headers = new Headers(sent[0]!.init?.headers);
    expect(headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers.get("x-csrf-token")).toBe("csrf-1");
  });

  it("says when the request was refused, and a second try is the same request", async () => {
    let refused = true;
    const { calls } = base({
      "POST /v1/demo/tusd-requests": () =>
        refused
          ? problem(503, "dependency-unavailable", { requestId: "req-77" })
          : json(202, { requestId: "req-2", status: "requested" }),
    });
    show({ lace: fakeHandle() });
    await connect();
    const button = await screen.findByRole("button", { name: BUTTON });
    await userEvent.click(button);

    const alert = await within(section("Balance")).findByRole("alert");
    expect(alert).toHaveTextContent("The request was not sent.");
    expect(alert).toHaveTextContent("Reference: req-77");
    expect(screen.queryByText("Requested.")).toBeNull();
    expect(button).toBeEnabled();

    refused = false;
    await userEvent.click(button);
    expect(await screen.findByText("Requested.")).toBeVisible();
    expect(within(section("Balance")).queryByRole("alert")).toBeNull();

    const keys = calls
      .filter((call) => call.key === "POST /v1/demo/tusd-requests")
      .map((call) => new Headers(call.init?.headers).get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("can be asked again for another address, as a new request", async () => {
    const lace = fakeHandle();
    const { calls } = base({
      "POST /v1/demo/tusd-requests": json(202, { requestId: "req-1", status: "requested" }),
    });
    show({ lace });
    await connect();
    await userEvent.click(await screen.findByRole("button", { name: BUTTON }));
    await screen.findByText("Requested.");

    lace.state.address = OTHER_ADDRESS;
    fireEvent.focus(window);
    await screen.findByText(OTHER_ADDRESS);

    expect(screen.queryByText("Requested.")).toBeNull();
    const button = screen.getByRole("button", { name: BUTTON });
    expect(button).toBeEnabled();
    await userEvent.click(button);
    await screen.findByText("Requested.");

    const sent = calls.filter((call) => call.key === "POST /v1/demo/tusd-requests");
    expect(
      sent.map((call) => (JSON.parse(call.init?.body as string) as { address: string }).address),
    ).toEqual([TEST_ADDRESS, OTHER_ADDRESS]);
    const [first, second] = sent.map((call) => new Headers(call.init?.headers).get("idempotency-key"));
    expect(first).not.toBe(second);
  });
});

describe("linking the wallet to the organisation", () => {
  const BUTTON = "Link this wallet to my organisation";
  const challenge = json(201, { nonce: NONCE, expiresAt: "2026-12-09T10:05:00.000Z" });

  it("explains the link, is labelled off-chain, and says the signature is not a transaction", async () => {
    base();
    show({ lace: fakeHandle() });
    await connect();

    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    expect(within(link).getByText("Off-chain")).toBeVisible();
    expect(await within(link).findByRole("button", { name: BUTTON })).toBeEnabled();
    expect(link).toHaveTextContent(/shows ClearShade that Hanse Tea Import controls this wallet.s key/);
    expect(link).toHaveTextContent(
      /Lace asks you to sign one line of text\. It is not a transaction, moves nothing and costs nothing/,
    );
  });

  it("links: one signature over the line with the nonce, then says the wallet is linked", async () => {
    const lace = fakeHandle();
    const { calls } = base({
      "POST /v1/me/wallet/challenge": challenge,
      "POST /v1/me/wallet": json(200, LINKED_HERE),
    });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    await userEvent.click(await within(link).findByRole("button", { name: BUTTON }));

    const done = await within(link).findByRole("status");
    expect(done).toHaveTextContent("This wallet is linked to Hanse Tea Import.");
    expect(done).toHaveTextContent("Linked on 9 Dec 2026, 10:00 UTC");
    expect(within(link).queryByRole("button", { name: BUTTON })).toBeNull();
    expect(within(link).queryByRole("alert")).toBeNull();

    expect(lace.handle.signData).toHaveBeenCalledExactlyOnceWith(
      TEST_ADDRESS,
      `ClearShade: link wallet ${TEST_ADDRESS} to organisation ${ORGANISATION.id}. Nonce: ${NONCE}`,
    );
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    const posts = calls.filter((call) => call.key.startsWith("POST /v1/me/wallet"));
    expect(keysOf(posts)).toEqual(["POST /v1/me/wallet/challenge", "POST /v1/me/wallet"]);
    for (const post of posts) expect(new Headers(post.init?.headers).get("x-csrf-token")).toBe("csrf-1");
  });

  it("shows it is waiting for the signature", async () => {
    const lace = fakeHandle();
    let sign!: () => void;
    lace.handle.signData.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          sign = () => resolve({ signature: "5a".repeat(70), key: "6b".repeat(42) });
        }),
    );
    base({ "POST /v1/me/wallet/challenge": challenge, "POST /v1/me/wallet": json(200, LINKED_HERE) });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    const button = await within(link).findByRole("button", { name: BUTTON });
    await userEvent.click(button);

    expect(await within(link).findByText("Waiting for the signature in Lace.")).toBeVisible();
    expect(button).toBeDisabled();
    await release(sign);
    expect(await within(link).findByText(/This wallet is linked to Hanse Tea Import/)).toBeVisible();
  });

  it("says a wallet already linked is linked, and offers no second link", async () => {
    base({ "GET /v1/me/wallet": json(200, { wallet: LINKED_HERE }) });
    show({ lace: fakeHandle() });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    expect(await within(link).findByText(/This wallet is linked to Hanse Tea Import/)).toBeVisible();
    expect(within(link).queryByRole("button", { name: BUTTON })).toBeNull();
  });

  it("says when the organisation is linked to another key, shows that key and offers to replace it", async () => {
    base({
      "GET /v1/me/wallet": json(200, {
        wallet: { keyHash: OTHER_PAYMENT_KEY, address: OTHER_ADDRESS, linkedAt: "2026-12-01T08:00:00.000Z" },
      }),
    });
    show({ lace: fakeHandle() });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });

    expect(await within(link).findByText(/Hanse Tea Import is linked to another wallet key/)).toBeVisible();
    expect(within(link).getByText(OTHER_PAYMENT_KEY)).toBeVisible();
    expect(link).toHaveTextContent(/Offers already addressed to the other key stay with that key/);
    expect(within(link).getByRole("button", { name: BUTTON })).toBeEnabled();
    expect(within(link).queryByText(/This wallet is linked to/)).toBeNull();
  });

  it("the link follows the wallet: after a switch to the linked account it reads as linked", async () => {
    const lace = fakeHandle({ address: OTHER_ADDRESS });
    base({ "GET /v1/me/wallet": json(200, { wallet: LINKED_HERE }) });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    expect(await within(link).findByText(/linked to another wallet key/)).toBeVisible();

    lace.state.address = TEST_ADDRESS;
    fireEvent.focus(window);
    expect(await within(link).findByText(/This wallet is linked to Hanse Tea Import/)).toBeVisible();
  });

  it("says nothing was signed when the user declines, and can be tried again", async () => {
    const lace = fakeHandle();
    lace.handle.signData.mockRejectedValueOnce(new WalletError("sign-refused"));
    const { calls } = base({
      "POST /v1/me/wallet/challenge": challenge,
      "POST /v1/me/wallet": json(200, LINKED_HERE),
    });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    const button = await within(link).findByRole("button", { name: BUTTON });
    await userEvent.click(button);

    const alert = await within(link).findByRole("alert");
    expect(alert).toHaveTextContent(
      "The signature was declined. The request in Lace was declined, so nothing was signed.",
    );
    expect(keysOf(calls)).not.toContain("POST /v1/me/wallet");
    expect(button).toBeEnabled();

    await userEvent.click(button);
    expect(await within(link).findByText(/This wallet is linked to Hanse Tea Import/)).toBeVisible();
    expect(within(link).queryByRole("alert")).toBeNull();
  });

  it("signs nothing when the wallet switched address, and shows the new address before a second try", async () => {
    const lace = fakeHandle();
    const { calls } = base({ "POST /v1/me/wallet/challenge": challenge });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    const button = await within(link).findByRole("button", { name: BUTTON });

    lace.state.address = OTHER_ADDRESS;
    await userEvent.click(button);

    const alert = await within(link).findByRole("alert");
    expect(alert).toHaveTextContent("The wallet switched to another address. Nothing was signed.");
    expect(lace.handle.signData).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain("POST /v1/me/wallet");
    // The page has taken over the address the wallet answers with now.
    expect(await screen.findByText(OTHER_ADDRESS)).toBeVisible();
    expect(screen.queryByText(TEST_ADDRESS)).toBeNull();
  });

  it("shows the API's refusal with its reference", async () => {
    base({
      "POST /v1/me/wallet/challenge": challenge,
      "POST /v1/me/wallet": problem(409, "conflict", { requestId: "req-9" }),
    });
    show({ lace: fakeHandle() });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    await userEvent.click(await within(link).findByRole("button", { name: BUTTON }));

    const alert = await within(link).findByRole("alert");
    expect(alert).toHaveTextContent("The wallet was not linked.");
    expect(alert).toHaveTextContent("Reference: req-9");
    expect(within(link).queryByText(/This wallet is linked to/)).toBeNull();
  });

  it("does not show an old failure for another address", async () => {
    const lace = fakeHandle();
    lace.handle.signData.mockRejectedValueOnce(new WalletError("sign-refused"));
    base({ "POST /v1/me/wallet/challenge": challenge });
    show({ lace });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });
    await userEvent.click(await within(link).findByRole("button", { name: BUTTON }));
    await within(link).findByRole("alert");

    lace.state.address = OTHER_ADDRESS;
    fireEvent.focus(window);
    await screen.findByText(OTHER_ADDRESS);
    expect(within(link).queryByRole("alert")).toBeNull();
  });

  it("says when the linked wallet could not be loaded, and loads it again on request", async () => {
    let down = true;
    base({
      "GET /v1/me/wallet": () => (down ? problem(403, "forbidden") : json(200, { wallet: LINKED_HERE })),
    });
    show({ lace: fakeHandle() });
    await connect();
    const link = await screen.findByRole("region", { name: "Link to your organisation" });

    const alert = await within(link).findByRole("alert");
    expect(alert).toHaveTextContent("The linked wallet could not be loaded.");
    expect(within(link).queryByRole("button", { name: BUTTON })).toBeNull();
    // The wallet itself is still shown.
    expect(screen.getByText(TEST_ADDRESS)).toBeVisible();

    down = false;
    await userEvent.click(within(alert).getByRole("button", { name: /Try again/ }));
    expect(await within(link).findByText(/This wallet is linked to Hanse Tea Import/)).toBeVisible();
  });
});
