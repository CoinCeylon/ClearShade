import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ListingForm, listingBlock } from "@/app/(portal)/exporter/titles/[id]/listings/new/listing-form";
import {
  BY_KEY,
  EMPTY_LISTING,
  minorUnits,
  toLocalInput,
  validateListing,
  type ListingInput,
} from "@/app/(portal)/exporter/titles/[id]/listings/new/listing-rules";

import { BANK_C } from "./check-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { bankConfirmed, listing, LISTING_ID } from "./listing-fixtures";
import {
  exporterSession,
  EXPORTER,
  HOLDER_KEY,
  IMPORTER,
  NEW_HOLDER_KEY,
  titleDetail,
  TITLE_ID,
  transaction,
} from "./title-fixtures";

type Routes = Parameters<typeof stubApi>[0];
type User = ReturnType<typeof userEvent.setup>;

const holder = { organisationId: EXPORTER.id, name: EXPORTER.name, keyHash: HOLDER_KEY };
const CREATE = `POST /v1/titles/${TITLE_ID}/listings`;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-09T08:00:00.000Z");

function page(title: Record<string, unknown> = {}, more: Routes = {}) {
  return stubApi({
    "GET /v1/auth/session": json(200, exporterSession()),
    [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder, ...title })),
    // The exporter's own organisation is among the answers; the form leaves it out.
    "GET /v1/organisations": json(200, [IMPORTER, EXPORTER]),
    "GET /v1/banks": json(200, [BANK_C]),
    "GET /v1/listings": json(200, { items: [] }),
    [CREATE]: json(202, { listingId: LISTING_ID, status: "pending", transactionId: "tx-9" }),
    [`GET /v1/listings/${LISTING_ID}`]: json(200, listing({ status: "pending", transactionId: "tx-9" })),
    "GET /v1/transactions/tx-9": json(200, transaction("submitted", { id: "tx-9", purpose: "list" })),
    ...more,
  });
}

async function open() {
  const rendered = renderApp(<ListingForm id={TITLE_ID} />);
  await screen.findByLabelText("Buyer");
  return rendered;
}

const sent = (calls: ReturnType<typeof stubApi>["calls"]) =>
  calls
    .filter((call) => call.key === CREATE)
    .map((call) => ({
      body: JSON.parse(call.init!.body as string) as Record<string, unknown>,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));

const expires = (inDays: number) => toLocalInput(Date.now() + inDays * DAY);
const setExpiry = (inDays: number) =>
  fireEvent.change(screen.getByLabelText("Offer expires"), { target: { value: expires(inDays) } });
const submit = (user: User, name: string | RegExp = "List the title") =>
  user.click(screen.getByRole("button", { name }));

/** Fills in a Mode B listing to the importer. */
async function fillSwap(user: User, price = "48,500") {
  await user.click(screen.getByLabelText("Atomic swap"));
  await user.selectOptions(screen.getByLabelText("Buyer"), IMPORTER.name);
  await user.type(screen.getByLabelText("Price, in tUSD-D"), price);
  setExpiry(7);
}

describe("validateListing", () => {
  const context = { pledged: false, holderKeyHash: HOLDER_KEY, now: NOW };
  const swap: ListingInput = {
    ...EMPTY_LISTING,
    settlement: "atomic_swap",
    buyer: IMPORTER.id,
    price: "48,500",
    expires: toLocalInput(NOW + 7 * DAY),
  };
  const errorsOf = (input: ListingInput, more: Partial<typeof context> = {}) => {
    const result = validateListing(input, { ...context, ...more });
    return result.ok ? {} : result.errors;
  };

  it("turns a complete Mode B listing into the request", () => {
    const result = validateListing(swap, context);
    expect(result).toEqual({
      ok: true,
      request: {
        buyerOrganisationId: IMPORTER.id,
        settlement: "atomic_swap",
        price: "48500",
        expiresAt: new Date(swap.expires).getTime(),
      },
    });
  });

  it("refuses the holder's own key as the buyer", () => {
    expect(errorsOf({ ...swap, buyer: BY_KEY, buyerKey: HOLDER_KEY.toUpperCase() }).buyerKey).toMatch(
      /already holds the title/,
    );
    expect(errorsOf({ ...swap, buyer: BY_KEY, buyerKey: "9c1d" }).buyerKey).toMatch(/56 hexadecimal/);
    const other = validateListing({ ...swap, buyer: BY_KEY, buyerKey: ` ${NEW_HOLDER_KEY} ` }, context);
    expect(other.ok && other.request).toMatchObject({ buyerKeyHash: NEW_HOLDER_KEY });
  });

  it.each(["0", "", "-5", "12.50", "abc", "000"])("refuses the price %j", (price) => {
    expect(errorsOf({ ...swap, price }).price).toBe("Enter the price in whole tUSD-D, above 0");
  });

  it("refuses an expiry that is past, too close or too far", () => {
    expect(errorsOf({ ...swap, expires: "" }).expires).toBe("Enter when the offer expires");
    expect(errorsOf({ ...swap, expires: toLocalInput(NOW - 60_000) }).expires).toBe(
      "The offer must expire in the future",
    );
    expect(errorsOf({ ...swap, expires: toLocalInput(NOW + 10 * 60_000) }).expires).toMatch(/30 minutes/);
    expect(errorsOf({ ...swap, expires: toLocalInput(NOW + 31 * DAY) }).expires).toMatch(/at most 30 days/);
    expect(errorsOf({ ...swap, expires: toLocalInput(NOW + 60 * 60_000) }).expires).toBeUndefined();
  });

  it("leaves a pledged title's lender time to approve", () => {
    const inAnHour = { ...swap, expires: toLocalInput(NOW + 60 * 60_000) };
    expect(errorsOf(inAnHour, { pledged: true }).expires).toMatch(/your lender has to approve/);
    expect(errorsOf({ ...swap, expires: toLocalInput(NOW + 3 * 60 * 60_000) }, { pledged: true })).toEqual(
      {},
    );
  });

  const modeA: ListingInput = {
    ...EMPTY_LISTING,
    settlement: "bank_confirmed",
    buyer: IMPORTER.id,
    buyerBank: BANK_C.id,
    expires: toLocalInput(NOW + 7 * DAY),
  };

  it("sends the terms of an unpledged Mode A sale in minor units, with no lender's share", () => {
    const result = validateListing(
      { ...modeA, price: "48,500.5", currency: "EUR", remittance: " INV-2612-017 " },
      context,
    );
    expect(result.ok && result.request).toEqual({
      buyerOrganisationId: IMPORTER.id,
      settlement: "bank_confirmed",
      buyerBankOrganisationId: BANK_C.id,
      expiresAt: new Date(modeA.expires).getTime(),
      terms: { price: 4_850_050, lender_amount: 0, currency: "EUR", remittance_account: "INV-2612-017" },
    });
    expect(errorsOf(modeA)).toEqual({
      price: "Enter the price as an amount above 0, such as 48500.00",
      remittance: "Enter the remittance reference",
    });
    expect(errorsOf({ ...modeA, buyerBank: "" }).buyerBank).toBe("Choose the buyer’s bank");
  });

  it("never sends terms for a pledged title, even if a price was typed before", () => {
    const result = validateListing(
      { ...modeA, price: "48500", remittance: "INV-2612-017" },
      { ...context, pledged: true },
    );
    expect(result.ok && result.request).toEqual({
      buyerOrganisationId: IMPORTER.id,
      settlement: "bank_confirmed",
      buyerBankOrganisationId: BANK_C.id,
      expiresAt: new Date(modeA.expires).getTime(),
    });
  });

  it("reads an amount in minor units", () => {
    expect(minorUnits("48,500.00")).toBe(4_850_000);
    expect(minorUnits("0.5")).toBe(50);
    expect(minorUnits("0")).toBeNull();
    expect(minorUnits("1.234")).toBeNull();
  });
});

describe("listingBlock", () => {
  const free = { status: "active", listed: false, pendingTransactionId: undefined } as const;
  it("lets the holder list an active or a pledged title", () => {
    expect(listingBlock(free, true)).toBeNull();
    expect(listingBlock({ ...free, status: "pledged" }, true)).toBeNull();
  });
  it.each([
    [free, false, /Only the holder/],
    [{ ...free, status: "issuing" }, true, /still being issued/],
    [{ ...free, status: "retired" }, true, /retired/],
    [{ ...free, status: "surrender_requested" }, true, /surrender/],
    [{ ...free, status: "listed", listed: true }, true, /already listed/],
    [{ ...free, pendingTransactionId: "tx-1" }, true, /in progress/],
  ] as const)("gives the reason for %o", (title, isHolder, reason) => {
    expect(listingBlock(title, isHolder)).toMatch(reason);
  });
});

describe("the listing form", () => {
  it("states what each way of settling makes public, before either is chosen", async () => {
    page();
    const { container } = await open();

    expect(screen.getByLabelText("Atomic swap")).toHaveAccessibleDescription(
      /The price and the lender’s share are public on Cardano\./,
    );
    expect(screen.getByLabelText("Bank-confirmed release")).toHaveAccessibleDescription(
      /Only a hash of the terms goes on Cardano; the importer’s bank is public\./,
    );
    // No price is asked for until the way of settling is known.
    expect(screen.queryByLabelText(/Price/)).toBeNull();
    expect(screen.queryByLabelText("Importer’s bank")).toBeNull();

    // The holder's own organisation is not offered as the buyer.
    const buyers = within(screen.getByLabelText("Buyer"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(buyers).toEqual(["Choose…", IMPORTER.name, "A buyer not on this list (enter a key hash)"]);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("asks a Mode B listing for a price, and warns that it will be public", async () => {
    const user = userEvent.setup();
    const { calls } = page();
    const { container } = await open();

    await fillSwap(user);
    expect(screen.getByText("This price will be public on Cardano.")).toBeVisible();
    expect(screen.queryByLabelText("Importer’s bank")).toBeNull();
    expect(screen.queryByLabelText("Remittance reference")).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);

    await submit(user);
    const heading = await screen.findByRole("heading", { name: "Listing sent" });
    expect(heading).toHaveFocus();
    // The listing's transaction is followed with the shared progress.
    expect(
      await screen.findByText("List for sale: sent to Cardano. Waiting for blocks to confirm it."),
    ).toBeVisible();

    const requests = sent(calls);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toEqual({
      buyerOrganisationId: IMPORTER.id,
      settlement: "atomic_swap",
      price: "48500",
      expiresAt: new Date(expires(7)).getTime(),
    });
    expect(requests[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses the holder's own key as the buyer, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = page();
    await open();

    await user.click(screen.getByLabelText("Atomic swap"));
    await user.selectOptions(screen.getByLabelText("Buyer"), "A buyer not on this list (enter a key hash)");
    await user.type(screen.getByLabelText("Buyer’s key hash"), HOLDER_KEY);
    await user.type(screen.getByLabelText("Price, in tUSD-D"), "0");
    setExpiry(-1);
    await submit(user);

    const key = screen.getByLabelText("Buyer’s key hash");
    expect(key).toBeInvalid();
    expect(key).toHaveAccessibleDescription("This key already holds the title. Enter the buyer’s key.");
    // The first field in error takes the focus.
    expect(key).toHaveFocus();
    expect(screen.getByLabelText("Price, in tUSD-D")).toHaveAccessibleDescription(
      "Enter the price in whole tUSD-D, above 0",
    );
    expect(screen.getByLabelText("Offer expires")).toHaveAccessibleDescription(
      "The offer must expire in the future",
    );
    expect(sent(calls)).toHaveLength(0);

    // Another key is accepted.
    await user.clear(key);
    await user.type(key, NEW_HOLDER_KEY);
    await user.clear(screen.getByLabelText("Price, in tUSD-D"));
    await user.type(screen.getByLabelText("Price, in tUSD-D"), "48500");
    setExpiry(7);
    await submit(user);
    await screen.findByRole("heading", { name: "Listing sent" });
    expect(sent(calls)[0]!.body).toMatchObject({ buyerKeyHash: NEW_HOLDER_KEY });
    expect(sent(calls)[0]!.body).not.toHaveProperty("buyerOrganisationId");
  });

  it("asks an unpledged Mode A listing for its terms, and says the operator will see them", async () => {
    const user = userEvent.setup();
    const { calls } = page(
      {},
      {
        [`GET /v1/listings/${LISTING_ID}`]: json(
          200,
          bankConfirmed({ status: "pending", transactionId: "tx-9" }),
        ),
      },
    );
    await open();

    await user.click(screen.getByLabelText("Bank-confirmed release"));
    expect(screen.getByText("The platform operator will see these terms.")).toBeVisible();
    expect(screen.queryByText("This price will be public on Cardano.")).toBeNull();

    await user.selectOptions(screen.getByLabelText("Buyer"), IMPORTER.name);
    await user.selectOptions(screen.getByLabelText("Importer’s bank"), "Bank C (Hamburg)");
    await user.type(screen.getByLabelText("Price"), "48500.00");
    await user.type(screen.getByLabelText("Remittance reference"), "INV-2612-017");
    setExpiry(7);
    await submit(user);
    await screen.findByRole("heading", { name: "Listing sent" });

    expect(sent(calls)[0]!.body).toEqual({
      buyerOrganisationId: IMPORTER.id,
      settlement: "bank_confirmed",
      buyerBankOrganisationId: BANK_C.id,
      expiresAt: new Date(expires(7)).getTime(),
      terms: { price: 4_850_000, lender_amount: 0, currency: "USD", remittance_account: "INV-2612-017" },
    });
  });

  it("has no price field for a pledged title sold through the banks, and sends no terms", async () => {
    const user = userEvent.setup();
    const { calls } = page(
      { status: "pledged", pledged: true },
      {
        [CREATE]: json(202, { listingId: LISTING_ID, status: "awaiting_lender" }),
        [`GET /v1/listings/${LISTING_ID}`]: json(
          200,
          bankConfirmed({ status: "awaiting_lender", pledged: true, termsHash: undefined }),
        ),
      },
    );
    const { container } = await open();

    expect(screen.getByText("This title is pledged.")).toBeVisible();
    // A price typed for the other mode does not survive the change of mode.
    await user.click(screen.getByLabelText("Atomic swap"));
    await user.type(screen.getByLabelText("Price, in tUSD-D"), "48500");
    await user.click(screen.getByLabelText("Bank-confirmed release"));

    expect(
      screen.getByText(/Terms are agreed with your lender; its node sends only the terms hash\./),
    ).toBeVisible();
    expect(screen.queryByLabelText(/Price/)).toBeNull();
    expect(screen.queryByLabelText("Currency")).toBeNull();
    expect(screen.queryByLabelText("Remittance reference")).toBeNull();
    expect(screen.queryByText("The platform operator will see these terms.")).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);

    await user.selectOptions(screen.getByLabelText("Buyer"), IMPORTER.name);
    await user.selectOptions(screen.getByLabelText("Importer’s bank"), "Bank C (Hamburg)");
    setExpiry(7);
    await submit(user, "Propose the sale to your lender");

    expect(await screen.findByRole("heading", { name: "Sale proposed to your lender" })).toHaveFocus();
    expect(
      screen.getByText("Waiting for your lender to approve the terms. Nothing is on Cardano yet."),
    ).toBeVisible();
    const body = sent(calls)[0]!.body;
    expect(body).toEqual({
      buyerOrganisationId: IMPORTER.id,
      settlement: "bank_confirmed",
      buyerBankOrganisationId: BANK_C.id,
      expiresAt: new Date(expires(7)).getTime(),
    });
    expect(JSON.stringify(body)).not.toMatch(/price|terms|amount|48500/i);
  });

  it("keeps one idempotency key when a failed listing is sent again", async () => {
    const user = userEvent.setup();
    let healthy = false;
    const { calls } = page(
      {},
      {
        [CREATE]: () =>
          healthy
            ? json(202, { listingId: LISTING_ID, status: "pending", transactionId: "tx-9" })
            : problem(503, "service-unavailable"),
      },
    );
    await open();

    await fillSwap(user);
    await submit(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The title was not listed.");
    expect(alert).toHaveTextContent("Sending again will not list the title twice.");

    healthy = true;
    await submit(user, "Try again");
    await screen.findByRole("heading", { name: "Listing sent" });
    const requests = sent(calls);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.key).toBe(requests[1]!.key);
  });

  it("uses a new idempotency key once the listing itself is changed", async () => {
    const user = userEvent.setup();
    const { calls } = page({}, { [CREATE]: problem(503, "service-unavailable") });
    await open();

    await fillSwap(user);
    await submit(user);
    await screen.findByRole("alert");
    await user.type(screen.getByLabelText("Price, in tUSD-D"), "0");
    await submit(user, "Try again");
    await screen.findByRole("alert");

    const requests = sent(calls);
    expect(requests.map((request) => request.body.price)).toEqual(["48500", "485000"]);
    expect(requests[0]!.key).not.toBe(requests[1]!.key);
  });

  it("is not offered while a sale of the title is already under way", async () => {
    page(
      { status: "pledged", pledged: true },
      {
        "GET /v1/listings": json(200, {
          items: [bankConfirmed({ status: "awaiting_lender", pledged: true })],
        }),
      },
    );
    renderApp(<ListingForm id={TITLE_ID} />);
    expect(await screen.findByText("A sale of this title is already under way.")).toBeVisible();
    expect(screen.queryByLabelText("Buyer")).toBeNull();
  });

  it("is not offered for a title that is already listed", async () => {
    page({ status: "listed", listed: true });
    renderApp(<ListingForm id={TITLE_ID} />);
    expect(await screen.findByText("This title is already listed for sale.")).toBeVisible();
  });
});
