import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { fromMinorUnits, minorUnits, readAmount } from "../src/format";
import { readShare, readTerms } from "../src/routes/listings";

import {
  BANK_A,
  bodyOf,
  HASH,
  json,
  keyOf,
  LISTING,
  MODE_A_LISTING,
  problem,
  renderConsole,
  seriousViolations,
  SESSION,
  stubNode,
  writes,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };
const LIST = "GET /api/listings/pending";
const SHORT = "aaaaaaaa…aaaaaa";
const card = async () =>
  within(await screen.findByRole("list", { name: "Listings" })).getByRole("region", {
    name: `Sale of title ${SHORT}`,
  });

const LIST_TX = {
  status: "built",
  txHash: null,
  signatures: [
    { signer: "lender", done: true },
    { signer: "holder", done: false },
  ],
  validTo: "2999-01-01T00:00:00.000Z",
};
const LISTED = {
  ...LISTING,
  state: "listed",
  lenderAmount: "35000.00",
  listTx: { status: "confirmed", txHash: HASH("5"), confirmations: { have: 3, need: 3 } },
};

describe("amounts as text", () => {
  it.each([
    ["35000", "35000.00"],
    ["35,000.5", "35000.50"],
    [" 35 000.05 ", "35000.05"],
    ["0", "0.00"],
    ["007.10", "7.10"],
  ])("reads %s as %s", (typed, amount) => {
    expect(readAmount(typed)).toBe(amount);
  });

  it.each(["", "abc", "35000.123", "-5", "1e5", "35.000,50", "1234567890123"])("refuses %s", (typed) => {
    expect(readAmount(typed)).toBeNull();
  });

  it("subtracts in the smallest unit, so nothing is rounded", () => {
    expect(minorUnits("48500.00") - minorUnits("35000.10")).toBe(BigInt(1349990));
    expect(fromMinorUnits(BigInt(1349990))).toBe("13499.90");
    expect(fromMinorUnits(BigInt(5))).toBe("0.05");
    expect(fromMinorUnits(BigInt(0))).toBe("0.00");
    // A sum that a floating-point number gets wrong.
    expect(fromMinorUnits(minorUnits("0.10") + minorUnits("0.20"))).toBe("0.30");
  });
});

describe("readShare", () => {
  it("takes any share from nothing up to the whole price", () => {
    expect(readShare("0", "48500.00")).toEqual({ lenderAmount: "0.00" });
    expect(readShare("35,000", "48500.00")).toEqual({ lenderAmount: "35000.00" });
    expect(readShare("48500.00", "48500.00")).toEqual({ lenderAmount: "48500.00" });
  });

  it.each([
    ["", "Enter your bank’s share"],
    ["a lot", "Enter an amount in figures, like 35000.00"],
    ["48500.01", "The share cannot be more than the price, 48,500.00 tUSD-D"],
  ])("refuses %s", (typed, error) => {
    expect(readShare(typed, "48500.00")).toEqual({ error });
  });
});

describe("readTerms", () => {
  const values = { price: "48,500", lenderAmount: "35000", currency: "USD", remittanceAccount: " ACC-1 " };

  it("reads the terms of a bank-confirmed sale", () => {
    expect(readTerms(values)).toEqual({
      terms: {
        mode: "bank_confirmed",
        price: "48500.00",
        lenderAmount: "35000.00",
        currency: "USD",
        remittanceAccount: "ACC-1",
      },
    });
    // The bank may take nothing, or everything.
    expect(readTerms({ ...values, lenderAmount: "0" })).toMatchObject({ terms: { lenderAmount: "0.00" } });
    expect(readTerms({ ...values, lenderAmount: "48500" })).toMatchObject({
      terms: { lenderAmount: "48500.00" },
    });
  });

  it.each([
    [{ price: "" }, { price: "Enter the price" }],
    [{ price: "lots" }, { price: "Enter an amount in figures, like 48500.00" }],
    [{ price: "0", lenderAmount: "0" }, { price: "The price must be more than zero" }],
    [{ lenderAmount: "" }, { lenderAmount: "Enter your bank’s share" }],
    [{ lenderAmount: "x" }, { lenderAmount: "Enter an amount in figures, like 35000.00" }],
    [{ lenderAmount: "48500.01" }, { lenderAmount: "The share cannot be more than the price" }],
    [{ remittanceAccount: "  " }, { remittanceAccount: "Enter the exporter’s account for the remainder" }],
    [{ remittanceAccount: "A".repeat(65) }, { remittanceAccount: "Use 64 characters or fewer" }],
  ])("refuses %j", (change, errors) => {
    expect(readTerms({ ...values, ...change })).toEqual({ errors });
  });

  it("accepts an account of exactly 64 characters", () => {
    expect(readTerms({ ...values, remittanceAccount: "A".repeat(64) })).toHaveProperty("terms");
  });
});

describe("listing approvals", () => {
  it("shows a proposed atomic swap with what is public, what is private and nothing on Cardano yet", async () => {
    stubNode({ ...base, [LIST]: json(200, { items: [LISTING] }) });
    renderConsole("/listings");

    const sale = await card();
    expect(within(sale).getByRole("link", { name: "Ceylon Spice Exports (Pvt) Ltd" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
    expect(sale).toHaveTextContent("Atomic swap (Mode B)");
    expect(sale).toHaveTextContent("Awaiting your approval");
    expect(sale).toHaveTextContent("dddddddd…dddddd");
    expect(sale).toHaveTextContent("48,500.00 tUSD-D");
    expect(sale).toHaveTextContent("14 Dec 2026, 08:30 UTC");
    expect(sale).toHaveTextContent("Outstanding on the loan35,000.00 USDPrivate to your bank");
    expect(sale).toHaveTextContent("Off-chain");
    expect(sale).toHaveTextContent("Nothing is on Cardano yet.");
    expect(sale).not.toHaveTextContent("Public on Cardano");
    // Nothing to cancel before the listing exists.
    expect(within(sale).queryByRole("button", { name: /Cancel/ })).toBeNull();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("approves an atomic swap with the bank's share, after the warning about what becomes public", async () => {
    const user = userEvent.setup();
    let current: object = LISTING;
    const { calls } = stubNode({
      ...base,
      [LIST]: () => json(200, { items: [current] }),
      "POST /api/listings/ls-2612-0004/approve": ({ body }) => {
        current = {
          ...LISTING,
          state: "listing",
          lenderAmount: (body as { lenderAmount: string }).lenderAmount,
          listTx: LIST_TX,
        };
        return json(200, current);
      },
    });
    renderConsole("/listings");
    // The button's name ends with the title it is for.
    const approve = within(await card()).getByRole("button", { name: /^Approve/ });
    expect(approve).toHaveTextContent(`Approve the sale of title ${SHORT}`);
    await user.click(approve);

    const dialog = await screen.findByRole("dialog", { name: "Approve this listing" });
    expect(dialog).toHaveTextContent(
      "Ceylon Spice Exports (Pvt) Ltd proposes to sell title aaaaaaaa…aaaaaa for 48,500.00 tUSD-D.",
    );
    expect(dialog).toHaveTextContent(
      "Approving publishes the price and your share on Cardano, linked to a one-time key, not to your bank.",
    );
    const field = within(dialog).getByLabelText("Your bank’s share in tUSD-D");
    // The outstanding loan is offered first.
    expect(field).toHaveValue("35000.00");
    expect(field).toHaveAccessibleDescription(
      "The outstanding loan is 35,000.00 USD. The share cannot be more than the price.",
    );
    expect(dialog).not.toHaveTextContent("cannot repay the loan in full");
    expect(await seriousViolations(document.body)).toEqual([]);

    await user.clear(field);
    await user.type(field, "50000");
    await user.click(within(dialog).getByRole("button", { name: "Approve the listing" }));
    expect(
      within(dialog).getByText("The share cannot be more than the price, 48,500.00 tUSD-D"),
    ).toBeVisible();
    expect(field).toBeInvalid();
    expect(writes(calls)).toHaveLength(0);

    await user.clear(field);
    await user.type(field, "35,000.5");
    await user.click(within(dialog).getByRole("button", { name: "Approve the listing" }));

    const outcome = (
      await screen.findByText(
        "Listing of title aaaaaaaa…aaaaaa approved with a share of 35,000.50 tUSD-D for your bank. The exporter signs the listing next.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    // The share and nothing else: no client, no loan amount.
    expect(bodyOf(sent[0])).toEqual({ mode: "atomic_swap", lenderAmount: "35000.50" });
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);

    // The listing is now on its way: the node has signed, the exporter has not.
    const sale = await card();
    await waitFor(() => expect(sale).toHaveTextContent("Being listed"));
    expect(sale).toHaveTextContent("Your bank’s share35,000.50 tUSD-D");
    expect(sale).toHaveTextContent(
      "List title aaaaaaaa…aaaaaa: the transaction is built and is being signed.",
    );
    expect(sale).toHaveTextContent("Lender (a one-time key): signed");
    expect(sale).toHaveTextContent("Exporter (holder of the title): waiting");
    expect(sale).toHaveTextContent("Public on Cardano");
    expect(within(sale).queryByRole("button", { name: /^Approve/ })).toBeNull();
  });

  it("offers no share for a loan in another currency, and says when the price is less than the loan", async () => {
    const user = userEvent.setup();
    stubNode({
      ...base,
      [LIST]: json(200, {
        items: [
          { ...LISTING, loanCurrency: "LKR", outstanding: "9000000.00" },
          { ...LISTING, id: "ls-2612-0006", titleId: HASH("b"), price: "34999.99" },
          { ...LISTING, id: "ls-2612-0008", titleId: HASH("c"), price: "35000.00" },
        ],
      }),
    });
    renderConsole("/listings");
    const SHORT_OF_LOAN =
      "The price is less than the outstanding loan, so this sale cannot repay the loan in full.";
    const openFor = async (title: string) => {
      await user.click(
        within(await screen.findByRole("region", { name: `Sale of title ${title}` })).getByRole("button", {
          name: /^Approve/,
        }),
      );
      return screen.findByRole("dialog");
    };
    const goBack = async (dialog: HTMLElement) => {
      await user.click(within(dialog).getByRole("button", { name: "Go back" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };

    // A loan in rupees is not compared with a price in tUSD-D, figure against figure.
    let dialog = await openFor(SHORT);
    const share = within(dialog).getByLabelText("Your bank’s share in tUSD-D");
    expect(share).toHaveValue("");
    expect(share).toHaveAccessibleDescription(
      "The outstanding loan is 9,000,000.00 LKR. The share cannot be more than the price.",
    );
    expect(dialog).not.toHaveTextContent(SHORT_OF_LOAN);
    await goBack(dialog);

    // One cent short of the loan.
    dialog = await openFor("bbbbbbbb…bbbbbb");
    expect(dialog).toHaveTextContent(SHORT_OF_LOAN);
    await goBack(dialog);

    // A price that repays the loan exactly.
    dialog = await openFor("cccccccc…cccccc");
    expect(within(dialog).getByLabelText("Your bank’s share in tUSD-D")).toHaveValue("35000.00");
    expect(dialog).not.toHaveTextContent(SHORT_OF_LOAN);
  });

  it("keeps the dialog open when the node refuses, and retries with the same key", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base,
      [LIST]: json(200, { items: [LISTING] }),
      "POST /api/listings/ls-2612-0004/approve": problem(409, "This listing has already been decided"),
    });
    renderConsole("/listings");
    const open = within(await card()).getByRole("button", { name: /^Approve/ });
    await user.click(open);
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Approve the listing" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The listing was not approved.");
    expect(screen.queryByText(/approved with a share/)).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "Approve the listing" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(keyOf(writes(calls)[0])).toBe(keyOf(writes(calls)[1]));

    // Going back returns focus to the button, and the refusal is not shown again.
    await user.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(open).toHaveFocus());
    await user.click(open);
    expect(within(await screen.findByRole("dialog")).queryByRole("alert")).toBeNull();
  });

  it("agrees the terms of a bank-confirmed sale, and shows no amount of it afterwards", async () => {
    const user = userEvent.setup();
    let current: object = MODE_A_LISTING;
    const { calls } = stubNode({
      ...base,
      [LIST]: () => json(200, { items: [current] }),
      "POST /api/listings/ls-2612-0005/approve": () => {
        current = {
          ...MODE_A_LISTING,
          state: "listing",
          lenderAmount: "35000.00",
          termsHash: HASH("e"),
          listTx: LIST_TX,
        };
        return json(200, current);
      },
    });
    renderConsole("/listings");
    const sale = await card();
    expect(sale).toHaveTextContent("Bank-confirmed (Mode A)");
    expect(sale).toHaveTextContent("Importer’s bankBank C (Hamburg)");
    expect(sale).not.toHaveTextContent("tUSD-D");
    const enter = within(sale).getByRole("button", { name: /^Enter the terms/ });
    expect(enter).toHaveTextContent(`Enter the terms of the sale of title ${SHORT}`);
    await user.click(enter);

    const dialog = await screen.findByRole("dialog", { name: "Agree the terms of this sale" });
    expect(dialog).toHaveTextContent(
      "The importer pays through Bank C (Hamburg), by ordinary bank transfer.",
    );
    expect(dialog).toHaveTextContent(
      "Your node hashes these terms and sends them to the importer’s bank node directly. The platform and Cardano receive only the hash.",
    );
    // The outstanding loan, in the loan's currency, is offered as the bank's share.
    expect(within(dialog).getByLabelText("Your bank’s share")).toHaveValue("35000.00");
    expect(within(dialog).getByLabelText("Currency")).toHaveValue("USD");
    expect(dialog).toHaveTextContent("Enter the price and your bank’s share to see the remainder");
    expect(await seriousViolations(document.body)).toEqual([]);

    await user.click(within(dialog).getByRole("button", { name: "Approve and send the terms" }));
    const price = within(dialog).getByLabelText("Price");
    expect(within(dialog).getByText("Enter the price")).toBeVisible();
    expect(within(dialog).getByText("Enter the exporter’s account for the remainder")).toBeVisible();
    expect(price).toHaveFocus();
    expect(price).toBeInvalid();
    expect(writes(calls)).toHaveLength(0);

    // Typing in a field takes its own error away and leaves the others.
    await user.type(price, "30000");
    expect(within(dialog).queryByText("Enter the price")).toBeNull();
    expect(price).not.toBeInvalid();
    expect(within(dialog).getByText("Enter the exporter’s account for the remainder")).toBeVisible();
    // No remainder is shown for a share that is more than the price.
    expect(dialog).toHaveTextContent("Enter the price and your bank’s share to see the remainder");
    await user.click(within(dialog).getByRole("button", { name: "Approve and send the terms" }));
    expect(within(dialog).getByText("The share cannot be more than the price")).toBeVisible();
    expect(within(dialog).getByLabelText("Your bank’s share")).toHaveFocus();

    // The whole price may be the bank's share: the exporter's remainder is then nothing.
    await user.clear(price);
    await user.type(price, "35000");
    expect(within(dialog).getByText("Remainder to the exporter: 0.00 USD")).toBeVisible();

    await user.clear(price);
    await user.type(price, "48,500");
    expect(within(dialog).getByText("Remainder to the exporter: 13,500.00 USD")).toBeVisible();
    await user.type(
      within(dialog).getByLabelText("Exporter’s account for the remainder"),
      "DEMO-EXPORTER-ACC-001",
    );
    await user.click(within(dialog).getByRole("button", { name: "Approve and send the terms" }));

    const outcome = (
      await screen.findByText(
        "Terms for title aaaaaaaa…aaaaaa agreed. Their hash is eeeeeeee…eeeeee. The exporter signs the listing next.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toEqual({
      mode: "bank_confirmed",
      price: "48500.00",
      lenderAmount: "35000.00",
      currency: "USD",
      remittanceAccount: "DEMO-EXPORTER-ACC-001",
    });
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);

    // What Cardano will show: the hash. No price, no share, no account.
    const after = await card();
    await waitFor(() => expect(after).toHaveTextContent(`Terms hash${HASH("e")}`));
    expect(after).toHaveTextContent("Cardano shows the hash of the terms and no amounts.");
    expect(after).not.toHaveTextContent("48,500.00");
    expect(after).not.toHaveTextContent("DEMO-EXPORTER-ACC-001");
    expect(after).not.toHaveTextContent("Your bank’s share");
  });

  it("sends the same terms again with the same key, and changed terms with a new one", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base,
      [LIST]: json(200, { items: [MODE_A_LISTING] }),
      "POST /api/listings/ls-2612-0005/approve": problem(503, "The importer’s bank node did not answer"),
    });
    renderConsole("/listings");
    await user.click(within(await card()).getByRole("button", { name: /^Enter the terms/ }));
    const dialog = await screen.findByRole("dialog");
    const price = within(dialog).getByLabelText("Price");
    await user.type(price, "48500");
    await user.type(within(dialog).getByLabelText("Exporter’s account for the remainder"), "ACC-1");
    const submit = within(dialog).getByRole("button", { name: "Approve and send the terms" });
    await user.click(submit);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The listing was not approved.");
    expect(screen.queryByText(/Terms for title .* agreed/)).toBeNull();

    await user.click(submit);
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    await user.clear(price);
    await user.type(price, "48600");
    await user.click(submit);
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    const keys = writes(calls).map(keyOf);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("cancels a listing only after the question, once", async () => {
    const user = userEvent.setup();
    let current: object = LISTED;
    const { calls } = stubNode({
      ...base,
      [LIST]: () => json(200, { items: [current] }),
      "POST /api/listings/ls-2612-0004/cancel": () => {
        current = {
          ...LISTED,
          state: "cancelling",
          cancelTx: { status: "submitted", txHash: HASH("6"), confirmations: { have: 1, need: 3 } },
        };
        return json(200, current);
      },
    });
    renderConsole("/listings");
    const sale = await card();
    expect(sale).toHaveTextContent("Listed");
    // The listing is on Cardano: its progress is over, and nothing says it is cancelled.
    expect(sale).not.toHaveTextContent("List title");
    expect(sale).not.toHaveTextContent("The listing is cancelled");
    expect(within(sale).getByRole("link", { name: /Cardano transaction 55555555…555555/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${HASH("5")}`,
    );
    // A Mode B sale is settled by the buyer on Cardano: there is nothing to follow on the release page.
    expect(within(sale).queryByRole("link", { name: /Mode A releases/ })).toBeNull();

    const open = within(sale).getByRole("button", { name: /^Cancel the listing/ });
    expect(open).toHaveTextContent(`Cancel the listing of title ${SHORT}`);
    await user.click(open);
    const dialog = await screen.findByRole("alertdialog", { name: "Cancel this listing?" });
    expect(dialog).toHaveTextContent(
      "Your node will cancel the listing of title aaaaaaaa…aaaaaa on Cardano. The title goes back to Pledged, with the same pledge, and Ceylon Spice Exports (Pvt) Ltd can propose a new sale.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(open).toHaveFocus());
    expect(writes(calls)).toHaveLength(0);

    await user.click(open);
    await user.click(await screen.findByRole("button", { name: "Cancel the listing" }));
    const outcome = (
      await screen.findByText(
        "Your node is cancelling the listing of title aaaaaaaa…aaaaaa. The title stays pledged to your bank.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.body).toBeUndefined();
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);

    const after = await card();
    await waitFor(() => expect(after).toHaveTextContent("Being cancelled"));
    expect(after).toHaveTextContent(
      "Cancel the listing of title aaaaaaaa…aaaaaa: sent to Cardano. 1 of 3 blocks have confirmed it.",
    );
    expect(within(after).queryByRole("button", { name: /Cancel the listing/ })).toBeNull();
  });

  it("says when the node refused to cancel, and shows a cancelled listing as cancelled", async () => {
    const user = userEvent.setup();
    const cancelled = {
      ...LISTED,
      id: "ls-2612-0007",
      titleId: HASH("b"),
      state: "cancelled",
      cancelTx: { status: "confirmed", txHash: HASH("6") },
    };
    const { calls } = stubNode({
      ...base,
      [LIST]: json(200, { items: [{ ...MODE_A_LISTING, ...{ state: "listed" } }, cancelled] }),
      "POST /api/listings/ls-2612-0005/cancel": problem(
        409,
        "Your bank has already signed the release of this title",
      ),
    });
    renderConsole("/listings");
    const sale = await card();
    // A bank-confirmed sale goes on, on the release page.
    expect(within(sale).getByRole("link", { name: /Mode A releases/ })).toHaveAttribute("href", "/releases");
    await user.click(within(sale).getByRole("button", { name: /^Cancel the listing/ }));
    await user.click(await screen.findByRole("button", { name: "Cancel the listing" }));
    expect(await within(sale).findByRole("alert")).toHaveTextContent("The listing was not cancelled.");
    expect(screen.queryByText(/is cancelling the listing/)).toBeNull();
    // The same action again carries the same key.
    await user.click(within(sale).getByRole("button", { name: /^Cancel the listing/ }));
    await user.click(await screen.findByRole("button", { name: "Cancel the listing" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(keyOf(writes(calls)[0])).toBe(keyOf(writes(calls)[1]));

    const gone = screen.getByRole("region", { name: "Sale of title bbbbbbbb…bbbbbb" });
    expect(gone).toHaveTextContent(
      "The listing is cancelled. The title is pledged to your bank’s one-time key as before.",
    );
    expect(within(gone).getByRole("link", { name: /Cardano transaction 66666666…666666/ })).toBeVisible();
    expect(within(gone).queryByRole("button")).toBeNull();
    // The cancellation is over: no progress of it is shown.
    expect(gone).not.toHaveTextContent("Cancel the listing of title");
  });

  it("says when there is nothing to approve, and when the list could not be loaded", async () => {
    stubNode({ ...base, [LIST]: json(200, { items: [] }) });
    const first = renderConsole("/listings");
    expect(await screen.findByRole("heading", { name: "No sales to approve" })).toBeVisible();
    expect(
      screen.getByText(/No exporter has proposed a sale of a title pledged to Bank A \(Colombo\)/),
    ).toBeVisible();
    first.unmount();

    stubNode({ ...base, [LIST]: problem(500) });
    renderConsole("/listings");
    expect(await screen.findByRole("heading", { name: "The listings could not be loaded" })).toBeVisible();
  });
});
