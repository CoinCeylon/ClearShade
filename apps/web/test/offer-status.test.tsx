import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OfferStatusScreen, saleSteps } from "@/app/(portal)/importer/offers/[id]/offer-status";
import { OfferSchema } from "@/lib/api/offers";

import { NOW } from "./buy-fixtures";
import { OTHER_ADDRESS_HEX, OTHER_PAYMENT_KEY } from "./fake-cip30";
import { fakeHandle } from "./fake-connector";
import { json, problem, seriousViolations, stubApi } from "./helpers";
import { bankOffer, BILL, offer, OFFER_ID, renderWithWallet, walletRoutes } from "./importer-fixtures";

/*
 * The status page of a sale settled through the importer's bank (Mode A). The importer signs
 * nothing there: the page only says how far the banks and the seller have come.
 */

type Routes = Parameters<typeof stubApi>[0];
const BANK_OFFER_ID = "listing-bank-1";
const BANK_BILL = "SOLU2612040017";
const BANK_TITLE = "5d".repeat(32);
const RELEASE_TX = "tx-release-1";
const OFFER = `GET /v1/listings/${BANK_OFFER_ID}`;
const TX = `GET /v1/transactions/${RELEASE_TX}`;
const PAID = "2026-12-10T07:00:00.000Z";
const RECEIVED = "2026-12-10T07:20:00.000Z";

const release = (status: string) => ({
  id: RELEASE_TX,
  purpose: "confirm_release",
  status,
  txHash: "e7".repeat(32),
  requiredSigners: [
    { role: "importer's bank", signed: true },
    { role: "holder", signed: true },
    { role: "fee sponsor", signed: true },
  ],
  validTo: new Date(NOW + 600_000).toISOString(),
});

const base = (answer: unknown, more: Routes = {}) =>
  stubApi({ ...walletRoutes(), [OFFER]: json(200, answer), ...more });
const show = (id = BANK_OFFER_ID, connected = true) =>
  renderWithWallet(<OfferStatusScreen id={id} />, { lace: fakeHandle() }, connected);
type Calls = ReturnType<typeof stubApi>["calls"];
/** Waits until the fake wallet is connected and the page has drawn again, so a test can say what is not there. */
async function connected(calls: Calls): Promise<void> {
  await waitFor(() => expect(calls.map((call) => call.key)).toContain("POST /api/chain/tx_info"));
  await new Promise((resolve) => setTimeout(resolve, 80));
}

const parsed = (change: Record<string, unknown> = {}) => OfferSchema.parse(bankOffer(change));
const statuses = (change: Record<string, unknown> = {}, now = NOW) =>
  saleSteps(parsed(change), now).map((step) => step.status);
/** The steps as the page draws them: each one's label with the word a screen reader gets for its state. */
const steps = async () => {
  const list = await screen.findByRole("list", { name: `Progress of the sale of Bill ${BANK_BILL}` });
  return within(list)
    .getAllByRole("listitem")
    .map((item) => item.querySelector("p")?.textContent);
};

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

describe("saleSteps", () => {
  it("goes from the payment, through the bank's and the seller's confirmation, to the release", () => {
    expect(statuses()).toEqual(["current", "upcoming", "upcoming", "upcoming"]);
    expect(statuses({ paymentConfirmedAt: PAID })).toEqual(["done", "done", "current", "upcoming"]);
    expect(statuses({ paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED })).toEqual([
      "done",
      "done",
      "done",
      "current",
    ]);
    expect(
      statuses({ paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED, releaseTransactionId: RELEASE_TX }),
    ).toEqual(["done", "done", "done", "current"]);
    expect(statuses({ status: "sold", paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED })).toEqual([
      "done",
      "done",
      "done",
      "done",
    ]);
  });

  it("takes a later step as proof of the earlier ones when the platform leaves their time out", () => {
    expect(statuses({ fundsConfirmedAt: RECEIVED })).toEqual(["done", "done", "done", "current"]);
    expect(statuses({ releaseTransactionId: RELEASE_TX })).toEqual(["done", "done", "done", "current"]);
    expect(statuses({ status: "sold" })).toEqual(["done", "done", "done", "done"]);
  });

  it("shows no step as under way once the offer has ended without a sale", () => {
    expect(statuses({ status: "cancelled" })).toEqual(["upcoming", "upcoming", "upcoming", "upcoming"]);
    expect(statuses({ status: "expired", paymentConfirmedAt: PAID })).toEqual([
      "done",
      "done",
      "upcoming",
      "upcoming",
    ]);
    // Past its time, though the platform still says open.
    expect(statuses({ expiresAt: new Date(NOW - 1000).toISOString() })).toEqual([
      "upcoming",
      "upcoming",
      "upcoming",
      "upcoming",
    ]);
    // A release that is under way is followed to its end, even past the offer's time.
    expect(
      statuses({ expiresAt: new Date(NOW - 1000).toISOString(), releaseTransactionId: RELEASE_TX }),
    ).toEqual(["done", "done", "done", "current"]);
  });

  it("names the importer's bank, and says when each confirmation came", () => {
    const [pay, bank, seller, last] = saleSteps(
      parsed({ paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED }),
      NOW,
    );
    expect(pay?.label).toBe("Pay through your bank, Bank C (Hamburg)");
    expect(bank?.detail).toBe("10 Dec 2026, 07:00 UTC");
    expect(seller?.detail).toBe("10 Dec 2026, 07:20 UTC");
    expect(last?.label).toBe("The title is released to your wallet’s key");
    expect(saleSteps(parsed({ buyerBank: undefined }), NOW)[0]?.label).toBe("Pay through your bank");
    expect(saleSteps(parsed({ status: "sold" }), NOW)[3]?.label).toBe(
      "Released: your wallet’s key holds the title",
    );
    // No time is made up for a confirmation the platform gave none for.
    expect(saleSteps(parsed(), NOW)[1]?.detail).toBeUndefined();
    expect(saleSteps(parsed(), NOW)[2]?.detail).toBeUndefined();
  });
});

describe("the status page of a sale settled through the bank", () => {
  it("shows the offer without a price, and the first step as the importer's to take", async () => {
    const { calls } = base(bankOffer());
    const { container } = show();

    const facts = within(await screen.findByRole("region", { name: `Bill ${BANK_BILL}` }));
    expect(facts.getByText(BANK_TITLE)).toBeVisible();
    expect(facts.getByText("Through your bank: Bank C (Hamburg)")).toBeVisible();
    // The price and the terms are with the banks, and are labelled as not on a chain.
    const terms = within(facts.getByText("Held by the banks").parentElement!);
    expect(terms.getByText("Off-chain")).toBeVisible();
    // Cardano has the hash of the terms, and the page says which is which.
    expect(facts.getByText("e8".repeat(32))).toBeVisible();
    expect(facts.getByText("Public on Cardano")).toBeVisible();
    expect(screen.queryByText(/tUSD-D/)).toBeNull();

    expect(await steps()).toEqual([
      "Pay through your bank, Bank C (Hamburg): In progress",
      "Your bank confirmed the payment: Not started",
      "The seller confirmed receipt: Not started",
      "The title is released to your wallet’s key: Not started",
    ]);
    expect(screen.getByText(/ClearShade does not see the payment/)).toBeVisible();
    expect(screen.getByText("Your bank asks for the release. You sign nothing.")).toBeVisible();
    // The offer names this wallet's key, and no release is under way: nothing is said of either.
    await connected(calls);
    expect(screen.queryByText(/names another key/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "The release on Cardano" })).toBeNull();
    // Nothing to sign, and nothing asked of the wallet or of a transaction.
    expect(screen.queryByRole("button")).toBeNull();
    expect(calls.map((call) => call.key).filter((key) => key.includes("/v1/transactions"))).toEqual([]);
    expect(screen.getByRole("link", { name: "Back to Offers" })).toHaveAttribute("href", "/importer/offers");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("moves on as the bank and the seller confirm", async () => {
    base(bankOffer({ paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED }));
    show();
    expect(await steps()).toEqual([
      "Pay through your bank, Bank C (Hamburg): Done",
      "Your bank confirmed the payment: Done",
      "The seller confirmed receipt: Done",
      "The title is released to your wallet’s key: In progress",
    ]);
    expect(screen.getByText("10 Dec 2026, 07:00 UTC")).toBeVisible();
    expect(screen.getByText("10 Dec 2026, 07:20 UTC")).toBeVisible();
    expect(screen.queryByText("The title is yours.")).toBeNull();
  });

  it("follows the release on Cardano once the bank has asked for it", async () => {
    const { calls } = base(
      bankOffer({ paymentConfirmedAt: PAID, fundsConfirmedAt: RECEIVED, releaseTransactionId: RELEASE_TX }),
      { [TX]: json(200, release("submitted")) },
    );
    show();
    expect(await screen.findByRole("heading", { name: "The release on Cardano" })).toBeVisible();
    expect(await screen.findByText(/Release/, { selector: "h3, h4, p, span, strong" })).toBeVisible();
    expect(calls.map((call) => call.key)).toContain(TX);
    expect(screen.queryByText("The title is yours.")).toBeNull();
  });

  it("says the title is the wallet's once it is released, with where to find and verify it", async () => {
    base(
      bankOffer({
        status: "sold",
        paymentConfirmedAt: PAID,
        fundsConfirmedAt: RECEIVED,
        releaseTransactionId: RELEASE_TX,
      }),
      { [TX]: json(200, release("confirmed")) },
    );
    const { container } = show();
    expect((await steps()).at(-1)).toBe("Released: your wallet’s key holds the title: Done");
    const done = screen.getByText("The title is yours.").closest("div")!;
    expect(within(done).getByRole("link", { name: "My titles" })).toHaveAttribute("href", "/importer/titles");
    expect(within(done).getByRole("link", { name: "Verify this title on Cardano" })).toHaveAttribute(
      "href",
      `/verify/${BANK_TITLE}`,
    );
    expect(screen.getByText("Yours")).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it.each([
    ["was withdrawn", { status: "cancelled" }, "The seller has withdrawn this offer."],
    ["ran out", { status: "expired" }, "This offer has run out."],
    ["is past its time", { expiresAt: new Date(NOW - 1000).toISOString() }, "This offer has run out."],
  ])("says the title was not released when the offer %s", async (_, change, words) => {
    base(bankOffer({ paymentConfirmedAt: PAID, ...change }));
    show();
    const notice = (await screen.findByText(words)).closest("div")!;
    expect(notice).toHaveTextContent("The title was not released. If you have paid, speak to your bank.");
    expect(await steps()).toEqual([
      "Pay through your bank, Bank C (Hamburg): Done",
      "Your bank confirmed the payment: Done",
      "The seller confirmed receipt: Not started",
      "The title is released to your wallet’s key: Not started",
    ]);
  });

  it("says so when the offer names another key than the connected wallet's", async () => {
    base(bankOffer({ buyer: { name: "Hanse Tea Import", keyHash: OTHER_PAYMENT_KEY } }));
    show();
    expect(await screen.findByText(/names another key than the connected wallet’s/)).toBeVisible();
  });

  it("does not speak of the key once the offer has ended: there is nothing left to release", async () => {
    const { calls } = base(
      bankOffer({ status: "cancelled", buyer: { name: "Hanse Tea Import", keyHash: OTHER_PAYMENT_KEY } }),
    );
    show();
    expect(await screen.findByText("The seller has withdrawn this offer.")).toBeVisible();
    await connected(calls);
    expect(screen.queryByText(/names another key/)).toBeNull();
  });

  it("does not call a sale ended while its release is under way, or once it is done", async () => {
    const past = new Date(NOW - 1000).toISOString();
    base(bankOffer({ expiresAt: past, releaseTransactionId: RELEASE_TX }), {
      [TX]: json(200, release("submitted")),
    });
    const releasing = show();
    expect(await screen.findByRole("heading", { name: "The release on Cardano" })).toBeVisible();
    expect(screen.queryByText(/This offer has run out|was not released/)).toBeNull();
    releasing.unmount();

    // Sold, though the platform names no release for it.
    base(bankOffer({ status: "sold", expiresAt: past }));
    show();
    expect(await screen.findByText("The title is yours.")).toBeVisible();
    expect(screen.queryByText(/This offer has run out|was not released/)).toBeNull();
    expect(screen.queryByRole("heading", { name: "The release on Cardano" })).toBeNull();
  });

  it("needs no wallet: the importer signs nothing here", async () => {
    base(bankOffer({ paymentConfirmedAt: PAID }));
    show(BANK_OFFER_ID, false);
    expect(await steps()).toHaveLength(4);
    expect(screen.queryByText("Connect your wallet first")).toBeNull();
    expect(screen.queryByText(/names another key/)).toBeNull();
  });

  it("names no lender and no amount, whatever the platform sends along", async () => {
    base(
      bankOffer({
        pledged: true,
        lender: { name: "Bank A", keyHash: OTHER_ADDRESS_HEX.slice(2, 58) },
        price: "50000",
        lenderAmount: "35000",
      }),
    );
    const { container } = show();
    await steps();
    expect(container).not.toHaveTextContent("Bank A");
    expect(container).not.toHaveTextContent(/50,000|35,000|tUSD-D/);
  });
});

describe("an offer that is not settled through a bank", () => {
  it("sends the importer on to pay with the wallet", async () => {
    stubApi({ ...walletRoutes(), [`GET /v1/listings/${OFFER_ID}`]: json(200, offer()) });
    show(OFFER_ID);
    const swap = within(await screen.findByRole("region", { name: "Paid on Cardano" }));
    expect(swap.getByRole("link", { name: "Pay and receive title" })).toHaveAttribute(
      "href",
      `/importer/offers/${OFFER_ID}/pay`,
    );
    expect(screen.getByRole("region", { name: `Bill ${BILL}` })).toBeVisible();
    expect(screen.queryByRole("list", { name: /Progress of the sale/ })).toBeNull();
    expect(screen.queryByText("Held by the banks")).toBeNull();
  });

  it("offers the status, not a second payment, once the offer is paid or a payment is under way", async () => {
    stubApi({
      ...walletRoutes(),
      [`GET /v1/listings/${OFFER_ID}`]: json(200, offer({ buyTransactionId: "tx-buy-1" })),
    });
    show(OFFER_ID);
    const swap = within(await screen.findByRole("region", { name: "Paid on Cardano" }));
    expect(swap.getByRole("link", { name: "View status" })).toBeVisible();
    expect(swap.queryByRole("link", { name: "Pay and receive title" })).toBeNull();
  });
});

describe("an offer that cannot be shown", () => {
  it("says there is no such offer for an ID the organisation has none under", async () => {
    stubApi({ ...walletRoutes(), [OFFER]: problem(404, "not-found") });
    show();
    const missing = within(await screen.findByRole("region", { name: "No such offer" }));
    expect(missing.getByRole("link", { name: "Your offers" })).toHaveAttribute("href", "/importer/offers");
  });

  it("says so when the offer cannot be loaded", async () => {
    stubApi({ ...walletRoutes(), [OFFER]: problem(503, "service-unavailable") });
    show();
    expect(await screen.findByText("The offer could not be loaded")).toBeVisible();
    expect(screen.getByRole("button", { name: /Try again/ })).toBeVisible();
  });
});
