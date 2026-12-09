import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { surrenderHref, surrenderWord, TitlesScreen } from "@/app/(portal)/importer/titles/titles-screen";

import { NOW, TITLE_ID } from "./buy-fixtures";
import { OTHER_ADDRESS, OTHER_PAYMENT_KEY, PAYMENT_KEY } from "./fake-cip30";
import { fakeHandle, type FakeHandle } from "./fake-connector";
import { json, problem, seriousViolations, stubApi } from "./helpers";
import {
  approvedTitle,
  BILL,
  HELD_TITLES,
  heldTitle,
  renderWithWallet,
  requestedTitle,
  walletRoutes,
} from "./importer-fixtures";

/* The importer's My titles page, with a fake wallet in place of the extension. */

type Routes = Parameters<typeof stubApi>[0];
const OTHER_TITLE = "9e".repeat(32);
const OTHER_BILL = "SOLU2611280031";

const base = (items: unknown[], more: Routes = {}) =>
  stubApi({
    ...walletRoutes(),
    [HELD_TITLES]: ({ query }) => json(200, { items: query.get("holder") === PAYMENT_KEY ? items : [] }),
    ...more,
  });
const show = (lace: FakeHandle = fakeHandle(), connected = true) => ({
  lace,
  ...renderWithWallet(<TitlesScreen />, { lace }, connected),
});
const row = async (bill: string) => {
  const cell = await screen.findByRole("cell", { name: bill });
  return within(cell.closest("tr")!);
};

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

describe("surrenderWord", () => {
  it("says how far the surrender of a title has come", () => {
    expect(surrenderWord(heldTitle() as never)).toBe("Surrender");
    expect(surrenderWord(heldTitle({ status: "pledged", pledged: true }) as never)).toBe("Surrender");
    expect(surrenderWord(requestedTitle() as never)).toBe("Surrender requested");
    expect(surrenderWord(heldTitle({ status: "surrender_requested" }) as never)).toBe("Surrender requested");
    expect(surrenderWord(approvedTitle() as never)).toBe("Sign surrender");
    expect(surrenderWord(heldTitle({ status: "retired" }) as never)).toBe("View surrender");
  });
});

describe("the My titles page", () => {
  it("lists the titles the wallet's key holds, with their state and when it came to hold them", async () => {
    base([
      heldTitle(),
      approvedTitle({
        id: OTHER_TITLE,
        blNumber: OTHER_BILL,
        vessel: { name: "Lanka Meridian" },
        voyage: "110E",
      }),
    ]);
    const { container } = show();

    const bought = await row(BILL);
    expect(bought.getByText("3c3c3c3c…3c3c3c")).toBeVisible();
    expect(bought.getByText("Serendib Pearl")).toBeVisible();
    expect(bought.getByText("Voyage 047W")).toBeVisible();
    expect(bought.getByText("Active")).toBeVisible();
    // Held since the sale, not since the carrier issued it.
    expect(bought.getByText("9 Dec 2026, 09:30 UTC")).toBeVisible();
    expect(bought.getByRole("link", { name: `Surrender: bill ${BILL}` })).toHaveAttribute(
      "href",
      `/importer/titles/${TITLE_ID}/surrender`,
    );
    expect(bought.getByRole("link", { name: `Verify: bill ${BILL} on Cardano` })).toHaveAttribute(
      "href",
      `/verify/${TITLE_ID}`,
    );
    expect(bought.getByRole("button", { name: `Copy the title ID of bill ${BILL}` })).toBeVisible();

    const approved = await row(OTHER_BILL);
    expect(approved.getByText("Surrender requested")).toBeVisible();
    expect(approved.getByRole("link", { name: `Sign surrender: bill ${OTHER_BILL}` })).toHaveAttribute(
      "href",
      surrenderHref(OTHER_TITLE),
    );

    expect(screen.getByRole("table", { name: "Titles held by this wallet" })).toBeVisible();
    expect(screen.getByText("Public on Cardano")).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("falls back on the day of issue when the platform does not say when the title changed hands", async () => {
    base([heldTitle({ acquiredAt: undefined })]);
    show();
    expect((await row(BILL)).getByText("1 Dec 2026, 06:00 UTC")).toBeVisible();
  });

  it("shows a pledged title as pledged, and a retired one with its surrender to view", async () => {
    base([
      heldTitle({ status: "pledged", pledged: true }),
      heldTitle({ id: OTHER_TITLE, blNumber: OTHER_BILL, status: "retired" }),
    ]);
    show();
    expect((await row(BILL)).getByText("Pledged")).toBeVisible();
    const retired = await row(OTHER_BILL);
    expect(retired.getByText("Retired")).toBeVisible();
    expect(retired.getByRole("link", { name: `View surrender: bill ${OTHER_BILL}` })).toBeVisible();
  });

  it("asks for the titles by the connected wallet's key", async () => {
    const asked: (string | null)[] = [];
    base([], {
      [HELD_TITLES]: ({ query }) => {
        asked.push(query.get("holder"));
        return json(200, { items: [] });
      },
    });
    show();
    expect(await screen.findByText("This wallet holds no titles")).toBeVisible();
    expect(asked).toEqual([PAYMENT_KEY]);
    expect(screen.getByRole("link", { name: "See your offers" })).toHaveAttribute("href", "/importer/offers");
  });

  it("changes with the wallet: another account's key has its own titles", async () => {
    const asked: (string | null)[] = [];
    base([], {
      [HELD_TITLES]: ({ query }) => {
        const holder = query.get("holder");
        asked.push(holder);
        return json(200, { items: holder === OTHER_PAYMENT_KEY ? [heldTitle()] : [] });
      },
    });
    const { lace } = show();
    expect(await screen.findByText("This wallet holds no titles")).toBeVisible();

    // The user switches account in the extension and comes back to the page.
    lace.state.address = OTHER_ADDRESS;
    window.dispatchEvent(new Event("focus"));
    expect(await screen.findByRole("cell", { name: BILL })).toBeVisible();
    expect(asked).toContain(OTHER_PAYMENT_KEY);
  });

  it("asks for nothing without a wallet, and sends the importer to connect one", async () => {
    const { calls } = base([heldTitle()]);
    show(fakeHandle(), false);
    expect(await screen.findByText("Connect your wallet first")).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to Wallet" })).toHaveAttribute("href", "/importer");
    expect(calls.map((call) => call.key)).not.toContain(HELD_TITLES);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("says so when the titles cannot be loaded, and loads them on a second try", async () => {
    let down = true;
    base([], {
      [HELD_TITLES]: () => (down ? problem(503, "service-unavailable") : json(200, { items: [heldTitle()] })),
    });
    show();
    expect(await screen.findByText("Your titles could not be loaded")).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await screen.findByRole("cell", { name: BILL })).toBeVisible();
  });

  it("does not take a title whose ID is not a title ID", async () => {
    base([heldTitle({ id: "not-a-title" })]);
    show();
    expect(await screen.findByText("Your titles could not be loaded")).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
