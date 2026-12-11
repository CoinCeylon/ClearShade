import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isOpen, offerName, splitOf } from "@/app/(portal)/importer/offer-parts";
import { OffersScreen } from "@/app/(portal)/importer/offers/offers-screen";
import { timeLeft } from "@/lib/format";

import { EXPIRES_AT, NOW, TITLE_ID } from "./buy-fixtures";
import { OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS } from "./fake-cip30";
import { fakeHandle } from "./fake-connector";
import { json, problem, seriousViolations, stubApi } from "./helpers";
import {
  bankOffer,
  BILL,
  BUY_TX_ID,
  offer,
  OFFER_ID,
  renderWithWallet,
  walletRoutes,
} from "./importer-fixtures";

/* The importer's Offers page, with a fake wallet in place of the extension. */

type Routes = Parameters<typeof stubApi>[0];
const OFFERS = "GET /v1/listings";

const base = (items: unknown[], more: Routes = {}) =>
  stubApi({
    ...walletRoutes(),
    [OFFERS]: json(200, { items }),
    "GET /v1/me/wallet": json(200, { wallet: null }),
    ...more,
  });
const show = (connected = true) => renderWithWallet(<OffersScreen />, { lace: fakeHandle() }, connected);
const card = async (name: string) => within(await screen.findByRole("article", { name }));
const urlsOf = (fetchStub: ReturnType<typeof stubApi>["fetchStub"]) =>
  fetchStub.mock.calls.map(([input]) => (typeof input === "string" ? input : ""));

// Only the clock's reading is fixed: timers run as usual, so the page still loads and answers.
beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

describe("timeLeft", () => {
  it.each([
    [0, null],
    [-5, null],
    [Number.NaN, null],
    [400, "less than a second"],
    [1000, "1 second"],
    [59_000, "59 seconds"],
    [61_000, "1 minute 1 second"],
    [12 * 60_000 + 5000, "12 minutes 5 seconds"],
    [3_600_000, "1 hour"],
    [3_600_000 + 60_000, "1 hour 1 minute"],
    [5 * 3_600_000 + 59_000, "5 hours"],
    [86_400_000, "1 day"],
    [2 * 86_400_000 + 3 * 3_600_000 + 59 * 60_000, "2 days 3 hours"],
  ])("writes %d ms as %s", (milliseconds, words) => {
    expect(timeLeft(milliseconds)).toBe(words);
  });
});

describe("what an offer is called and what it pays", () => {
  it("names the bill when the platform gives one, and otherwise the title", () => {
    expect(offerName({ blNumber: BILL, titleId: TITLE_ID })).toBe(`Bill ${BILL}`);
    expect(offerName({ titleId: TITLE_ID })).toBe("Title 3c3c3c3c…3c3c3c");
  });

  it("splits the price between the lender and the seller", () => {
    expect(splitOf({ price: "50000", lenderAmount: "35000" })).toEqual({
      price: "50000",
      lender: "35000",
      seller: "15000",
    });
    expect(splitOf({ price: "50000" })).toEqual({ price: "50000", lender: "0", seller: "50000" });
    expect(splitOf({ price: "50000", lenderAmount: "50000" })?.seller).toBe("0");
    // No price, or a lender owed more than the price: there is no split to state.
    expect(splitOf({})).toBeNull();
    expect(splitOf({ price: "50000", lenderAmount: "50001" })).toBeNull();
  });

  it("counts an offer as open only while it is open and its time has not passed", () => {
    const expiresAt = new Date(EXPIRES_AT).toISOString();
    expect(isOpen({ status: "open", expiresAt }, EXPIRES_AT - 1)).toBe(true);
    expect(isOpen({ status: "open", expiresAt }, EXPIRES_AT)).toBe(false);
    expect(isOpen({ status: "sold", expiresAt }, NOW)).toBe(false);
    expect(isOpen({ status: "expired", expiresAt }, NOW)).toBe(false);
  });
});

describe("the Offers page", () => {
  it("asks for a wallet first, and asks the platform nothing about offers without one", async () => {
    const { calls } = base([offer()]);
    const { container } = show(false);

    expect(await screen.findByRole("heading", { name: "Connect your wallet first" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to Wallet" })).toHaveAttribute("href", "/importer");
    expect(calls.map((call) => call.key)).not.toContain(OFFERS);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("asks for the offers of the connected wallet's key", async () => {
    const { fetchStub } = base([offer()]);
    show();
    await screen.findByRole("article", { name: `Bill ${BILL}` });
    expect(urlsOf(fetchStub).filter((url) => url.includes("/v1/listings"))).toEqual([
      `/mock-api/v1/listings?buyer=${PAYMENT_KEY}`,
    ]);
  });

  it("shows a Mode B offer with its price, its split, its expiry and the way to pay", async () => {
    base([offer()]);
    const { container } = show();

    const swap = await card(`Bill ${BILL}`);
    expect(swap.getByText("Open")).toBeVisible();
    expect(swap.getByText(TITLE_ID)).toBeVisible();
    expect(swap.getByText("Ceylon Leaf Exports")).toBeVisible();
    expect(swap.getByText("50,000 tUSD-D")).toBeVisible();
    expect(
      swap.getByText("35,000 tUSD-D to the lender (one-time key), 15,000 tUSD-D to the seller."),
    ).toBeVisible();
    expect(swap.getByText("Public on Cardano")).toBeVisible();
    expect(swap.getByText("12 Dec 2026, 08:00 UTC")).toBeVisible();
    expect(swap.getByText("2 days left")).toBeVisible();
    expect(swap.getByRole("link", { name: `Pay and receive title: Bill ${BILL}` })).toHaveAttribute(
      "href",
      `/importer/offers/${OFFER_ID}/pay`,
    );
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("never names the lender: it is the lender (one-time key)", async () => {
    base([offer(), bankOffer()]);
    const { container } = show();
    await screen.findByRole("article", { name: `Bill ${BILL}` });
    expect(container).toHaveTextContent("the lender (one-time key)");
    expect(container.textContent).not.toMatch(/Bank A|First Ceylon/);
  });

  it("states no split for a title that is not pledged", async () => {
    base([offer({ pledged: false, lenderAmount: undefined })]);
    show();
    const swap = await card(`Bill ${BILL}`);
    expect(swap.getByText("50,000 tUSD-D")).toBeVisible();
    expect(swap.queryByText(/to the lender/)).toBeNull();
  });

  it("shows a Mode A offer with the importer's bank and no price, and nothing to sign", async () => {
    base([bankOffer()]);
    show();
    const sale = await card("Bill SOLU2612040017");
    expect(sale.getByText("Through your bank: Bank C (Hamburg)")).toBeVisible();
    expect(sale.getByText(/Cardano holds only a hash of them/)).toBeVisible();
    expect(sale.getByText(/Pay through your bank\. Your bank confirms the payment/)).toBeVisible();
    expect(sale.queryByText(/tUSD-D/)).toBeNull();
    // Nothing to pay here: the one link follows the sale.
    const links = sale.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAccessibleName("View status: Bill SOLU2612040017");
    expect(links[0]).toHaveAttribute("href", "/importer/offers/listing-bank-1");
  });

  it("says so once the importer's bank has confirmed a Mode A payment", async () => {
    base([bankOffer({ paymentConfirmedAt: "2026-12-10T07:00:00.000Z" })]);
    show();
    expect(await screen.findByText(/Your bank has confirmed the payment/)).toBeVisible();
  });

  it.each([
    ["is released", bankOffer({ status: "sold" })],
    [
      "is being released, though its time has passed",
      bankOffer({ releaseTransactionId: "tx-release-1", expiresAt: new Date(NOW - 1000).toISOString() }),
    ],
  ])("still gives the status of a Mode A sale that %s", async (_, sale) => {
    base([sale]);
    show();
    const shown = await card("Bill SOLU2612040017");
    expect(shown.getByRole("link", { name: "View status: Bill SOLU2612040017" })).toHaveAttribute(
      "href",
      "/importer/offers/listing-bank-1",
    );
    expect(shown.queryByText(/This offer has run out/)).toBeNull();
  });

  it("gives no status for a Mode A offer that ran out with no release under way", async () => {
    base([bankOffer({ expiresAt: new Date(NOW - 1000).toISOString() })]);
    show();
    const shown = await card("Bill SOLU2612040017");
    expect(shown.getByText(/This offer has run out/)).toBeVisible();
    expect(shown.queryByRole("link")).toBeNull();
  });

  it("offers the status, not a second payment, once this wallet has a Buy under way", async () => {
    base([offer({ buyTransactionId: BUY_TX_ID })]);
    show();
    const link = await screen.findByRole("link", { name: `View status: Bill ${BILL}` });
    expect(link).toHaveAttribute("href", `/importer/offers/${OFFER_ID}/pay`);
    expect(screen.queryByRole("link", { name: /Pay and receive title/ })).toBeNull();
  });

  it("marks a paid offer as the wallet's, with its status", async () => {
    base([offer({ status: "sold", buyTransactionId: BUY_TX_ID })]);
    show();
    const swap = await card(`Bill ${BILL}`);
    expect(swap.getByText("Yours")).toBeVisible();
    expect(swap.getByRole("link", { name: `View status: Bill ${BILL}` })).toBeVisible();
    expect(swap.queryByText(/left$/)).toBeNull();
  });

  it.each([
    ["the platform says it expired", offer({ status: "expired" })],
    [
      "its time has passed though the platform still says open",
      offer({ expiresAt: new Date(NOW - 1000).toISOString() }),
    ],
  ])("gives no way to pay once %s", async (_, expired) => {
    base([expired]);
    show();
    const swap = await card(`Bill ${BILL}`);
    expect(swap.getByText("Expired")).toBeVisible();
    expect(swap.getByText("This offer has run out. Ask the seller for a new one.")).toBeVisible();
    expect(swap.queryByRole("link")).toBeNull();
  });

  it("names an offer to a bare key by its title, since the platform gives no bill for it", async () => {
    base([offer({ blNumber: undefined, seller: undefined })]);
    show();
    const swap = await card("Title 3c3c3c3c…3c3c3c");
    expect(swap.queryByText("Offered by")).toBeNull();
    expect(swap.getByRole("link", { name: "Pay and receive title: Title 3c3c3c3c…3c3c3c" })).toBeVisible();
  });

  it("shows a status it does not know as it is, with no way to pay", async () => {
    base([offer({ status: "frozen" })]);
    show();
    const swap = await card(`Bill ${BILL}`);
    expect(swap.getByText("frozen")).toBeVisible();
    expect(swap.getByText("This offer is no longer open.")).toBeVisible();
    expect(swap.queryByRole("link")).toBeNull();
  });

  it("says there are no offers, shows the key to share, and says when the wallet is not linked", async () => {
    base([]);
    const { container } = show();

    expect(await screen.findByRole("heading", { name: "No offers for this wallet" })).toBeVisible();
    expect(screen.getByText(PAYMENT_KEY)).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy key hash" })).toBeVisible();
    expect(await screen.findByText(/This wallet is not linked to your organisation/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Link this wallet on the Wallet page" })).toHaveAttribute(
      "href",
      "/importer",
    );
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("says when the organisation has linked another wallet", async () => {
    const linked = {
      keyHash: OTHER_PAYMENT_KEY,
      address: TEST_ADDRESS,
      linkedAt: "2026-12-09T10:00:00.000Z",
    };
    base([], { "GET /v1/me/wallet": json(200, { wallet: linked }) });
    show();
    expect(await screen.findByText(/Your organisation has linked another wallet/)).toBeVisible();
  });

  it("says nothing about linking when this is the linked wallet", async () => {
    const linked = { keyHash: PAYMENT_KEY, address: TEST_ADDRESS, linkedAt: "2026-12-09T10:00:00.000Z" };
    const { calls } = base([], { "GET /v1/me/wallet": json(200, { wallet: linked }) });
    show();
    await screen.findByRole("heading", { name: "No offers for this wallet" });
    await vi.waitFor(() => expect(calls.map((call) => call.key)).toContain("GET /v1/me/wallet"));
    // Give the answer time to reach the page: only then does its silence mean anything.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
    expect(screen.queryByRole("link", { name: /Link this wallet/ })).toBeNull();
  });

  it("says the offers could not be loaded, and tries again when asked", async () => {
    let fail = true;
    base([], {
      [OFFERS]: () => (fail ? problem(503, "service-unavailable") : json(200, { items: [offer()] })),
    });
    show();

    expect(await screen.findByRole("heading", { name: "The offers could not be loaded" })).toBeVisible();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("article", { name: `Bill ${BILL}` })).toBeVisible();
  });

  it("does not show an answer it cannot read as a list of offers", async () => {
    base([], { [OFFERS]: json(200, { items: [{ ...offer(), titleId: "not-a-title" }] }) });
    show();
    expect(await screen.findByRole("heading", { name: "The offers could not be loaded" })).toBeVisible();
    expect(screen.queryByRole("article")).toBeNull();
  });
});
