import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useWalletBalance } from "@/lib/wallet/balance";
import { REMEMBERED_WALLET, useWallet, WalletProvider } from "@/lib/wallet/provider";
import type { WalletHandle } from "@/lib/wallet/types";

import { OTHER_ADDRESS, TEST_ADDRESS, TX_A } from "./fake-cip30";
import { fakeConnector, fakeHandle, knownTx, type FakeHandle } from "./fake-connector";
import { json, renderApp, stubApi } from "./helpers";

/*
 * The wallet provider used by a page that calls it directly. The Wallet screen never starts a
 * second connection while one is under way (its buttons are off meanwhile), but the pay and
 * surrender pages of the next parts call the same provider, so its own rules are held here.
 */

function Probe() {
  const { state, connection, connect, disconnect, remembered } = useWallet();
  return (
    <div>
      <p data-testid="status">{state.status}</p>
      <p data-testid="wallet">{connection?.walletId ?? "none"}</p>
      <p data-testid="address">{connection?.changeAddress ?? "none"}</p>
      <p data-testid="remembered">{remembered ?? "none"}</p>
      <button onClick={() => void connect("lace")}>lace</button>
      <button onClick={() => void connect("eternl")}>eternl</button>
      <button onClick={disconnect}>disconnect</button>
    </div>
  );
}

/** A connector whose `enable` for Lace answers only when the test says so. */
function slowLace(wallets: Record<string, FakeHandle>) {
  const fake = fakeConnector(wallets);
  let answer!: (handle: WalletHandle) => void;
  const quick = fake.enable.getMockImplementation()!;
  fake.enable.mockImplementation((id: string) =>
    id === "lace" ? new Promise<WalletHandle>((resolve) => (answer = resolve)) : quick(id),
  );
  return {
    ...fake,
    answerLace: () =>
      act(async () => {
        answer(wallets.lace!.handle);
        await Promise.resolve();
      }),
  };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

beforeEach(() => {
  window.localStorage.clear();
  stubApi({ "POST /api/chain/tx_info": json(200, [knownTx(TX_A)]) });
});

describe("the wallet provider", () => {
  it("the answer to an earlier connection does not replace a later one", async () => {
    const fake = slowLace({
      lace: fakeHandle({ name: "Lace" }),
      eternl: fakeHandle({ name: "Eternl", address: OTHER_ADDRESS }),
    });
    render(
      <WalletProvider connector={fake.connector}>
        <Probe />
      </WalletProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "lace" }));
    expect(screen.getByTestId("status")).toHaveTextContent("connecting");
    await userEvent.click(screen.getByRole("button", { name: "eternl" }));
    expect(await screen.findByText(OTHER_ADDRESS)).toBeVisible();

    // Lace answers at last. The user has moved on to Eternl.
    await fake.answerLace();
    await settle();
    expect(screen.getByTestId("wallet")).toHaveTextContent("eternl");
    expect(screen.getByTestId("address")).toHaveTextContent(OTHER_ADDRESS);
    expect(window.localStorage.getItem(REMEMBERED_WALLET)).toBe("eternl");
  });

  it("a connection that answers after a disconnect connects nothing and is not remembered", async () => {
    const fake = slowLace({ lace: fakeHandle() });
    render(
      <WalletProvider connector={fake.connector}>
        <Probe />
      </WalletProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "lace" }));
    await userEvent.click(screen.getByRole("button", { name: "disconnect" }));
    expect(screen.getByTestId("status")).toHaveTextContent("idle");

    await fake.answerLace();
    await settle();
    expect(screen.getByTestId("status")).toHaveTextContent("idle");
    expect(screen.getByTestId("address")).toHaveTextContent("none");
    expect(screen.queryByText(TEST_ADDRESS)).toBeNull();
    expect(window.localStorage.getItem(REMEMBERED_WALLET)).toBeNull();
  });

  it("a failure that arrives after a disconnect is not shown", async () => {
    const lace = fakeHandle({ networkId: 1 });
    const fake = slowLace({ lace });
    render(
      <WalletProvider connector={fake.connector}>
        <Probe />
      </WalletProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "lace" }));
    await userEvent.click(screen.getByRole("button", { name: "disconnect" }));
    await fake.answerLace();
    await settle();
    expect(screen.getByTestId("status")).toHaveTextContent("idle");
  });

  it("names the wallet connected last time only while it is installed", async () => {
    window.localStorage.setItem(REMEMBERED_WALLET, "eternl");
    const wallets: Record<string, FakeHandle> = { lace: fakeHandle() };
    const fake = fakeConnector(wallets);
    render(
      <WalletProvider connector={fake.connector}>
        <Probe />
      </WalletProvider>,
    );
    await waitFor(() => expect(fake.installed).toHaveBeenCalled());
    await settle();
    expect(screen.getByTestId("remembered")).toHaveTextContent("none");

    // Eternl is switched on again: now there is something to reconnect to.
    wallets.eternl = fakeHandle({ name: "Eternl" });
    await waitFor(() => expect(screen.getByTestId("remembered")).toHaveTextContent("eternl"), {
      timeout: 4000,
    });
  });

  it("asks no wallet for a balance while none is connected", async () => {
    function BalanceProbe() {
      const balance = useWalletBalance();
      return (
        <p data-testid="balance">
          {balance.status} {balance.fetchStatus} {balance.data?.lovelace ?? "-"}
        </p>
      );
    }
    const lace = fakeHandle();
    const fake = fakeConnector({ lace });
    renderApp(
      <WalletProvider connector={fake.connector}>
        <Probe />
        <BalanceProbe />
      </WalletProvider>,
    );
    await settle();
    expect(screen.getByTestId("balance")).toHaveTextContent("pending idle -");
    expect(lace.handle.balance).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "lace" }));
    await waitFor(() => expect(screen.getByTestId("balance")).toHaveTextContent("success idle 200000000"));
  });

  it("refuses to be used outside the provider", () => {
    // React reports the error on the console as well; that report is not what is tested.
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(() => render(<Probe />)).toThrow("useWallet needs a WalletProvider above it");
    } finally {
      report.mockRestore();
    }
  });
});
