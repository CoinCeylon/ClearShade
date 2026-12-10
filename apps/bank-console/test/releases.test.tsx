import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { readPaymentReference, remainderOf } from "../src/routes/releases";

import {
  BANK_A,
  BANK_C,
  bodyOf,
  HASH,
  json,
  keyOf,
  problem,
  renderConsole,
  SALE,
  seriousViolations,
  SESSION,
  stubNode,
  writes,
} from "./helpers";

const lender = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };
const importerBank = { "GET /api/config": json(200, BANK_C), "GET /api/me": json(200, SESSION) };
const LIST = "GET /api/mode-a";
const card = async () =>
  within(await screen.findByRole("list", { name: "Mode A sales" })).getByRole("region", {
    name: "Sale of title aaaaaaaa…aaaaaa",
  });
/** Who has signed, as the card lists it. */
const signatures = (sale: HTMLElement) =>
  within(within(sale).getByRole("list", { name: "Signatures on the release" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent);

/** The sale as Bank C's node gives it: no loan, no client. */
const BOUGHT = { ...SALE, role: "importer_bank", loanId: null, exporter: null };
const BUILT = {
  status: "built",
  txHash: null,
  validTo: "2999-01-01T00:00:00.000Z",
};
/** After the importer's bank confirmed: its signature is there and the release transaction exists. */
const PAID = {
  state: "awaiting_signatures",
  signatures: { importerBank: true, holder: false, lender: false },
  tx: BUILT,
};

describe("remainderOf and readPaymentReference", () => {
  it("leaves the exporter the price less the lender's share", () => {
    expect(remainderOf({ price: "48500.00", lenderAmount: "35000.00" })).toBe("13500.00");
    expect(remainderOf({ price: "48500.00", lenderAmount: "48500.00" })).toBe("0.00");
    expect(remainderOf({ price: "48500.00", lenderAmount: "0.00" })).toBe("48500.00");
    // Terms that could not have been agreed are not turned into a figure.
    expect(remainderOf({ price: "100.00", lenderAmount: "100.01" })).toBeNull();
  });

  it("reads a payment reference of 1 to 64 characters, without the spaces around it", () => {
    expect(readPaymentReference("  HAM-2026-778812 ")).toEqual({ paymentReference: "HAM-2026-778812" });
    expect(readPaymentReference("R".repeat(64))).toEqual({ paymentReference: "R".repeat(64) });
    expect(readPaymentReference("")).toEqual({ error: "Enter your bank’s payment reference" });
    expect(readPaymentReference("   ")).toEqual({ error: "Enter your bank’s payment reference" });
    expect(readPaymentReference("R".repeat(65))).toEqual({ error: "Use 64 characters or fewer" });
  });
});

describe("Mode A releases, as the lender", () => {
  it("shows the agreed terms, who has signed, and waits for the importer's bank", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...lender, [LIST]: json(200, { items: [SALE] }) });
    renderConsole("/releases");

    const sale = await card();
    expect(sale).toHaveTextContent("Your bank is the lender.");
    expect(within(sale).getByRole("link", { name: "Ceylon Spice Exports (Pvt) Ltd" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
    expect(sale).toHaveTextContent("Awaiting the payment");
    expect(sale).toHaveTextContent("Price48,500.00 USD");
    expect(sale).toHaveTextContent("Your bank’s share35,000.00 USD");
    expect(sale).toHaveTextContent("Remainder to the exporter13,500.00 USD");
    expect(sale).toHaveTextContent("Exporter’s accountDEMO-EXPORTER-ACC-001");
    expect(sale).toHaveTextContent(
      "Held by your bank, the exporter and the importer’s bank. Never sent to the platform.",
    );
    expect(sale).toHaveTextContent(`Terms hash${HASH("e")}Public on Cardano`);
    expect(sale).toHaveTextContent("Listing expires16 Dec 2026, 08:30 UTC");
    expect(signatures(sale)).toEqual([
      "WaitingImporter’s bank",
      "WaitingExporter (holder of the title)",
      "WaitingYour bank, with a one-time key",
    ]);

    // A pledged title, and a sale that is still open.
    expect(sale).not.toHaveTextContent("This title is not pledged");
    expect(sale).not.toHaveTextContent("Nothing was released");
    expect(sale).not.toHaveTextContent("The title has moved");

    // The release transaction does not exist until the importer's bank has confirmed the payment.
    const sign = within(sale).getByRole("button", { name: /^Sign the release/ });
    expect(sign).toBeDisabled();
    expect(sign).toHaveAccessibleDescription("The importer’s bank has not confirmed the payment yet");
    await user.click(sign);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Confirming the payment is the importer's bank's act, not the lender's.
    expect(within(sale).queryByRole("button", { name: /Confirm the payment/ })).toBeNull();
    expect(writes(calls)).toHaveLength(0);
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("signs the release only when the officer states that the funds arrived and the remainder went out", async () => {
    const user = userEvent.setup();
    let current: object = { ...SALE, ...PAID };
    const { calls } = stubNode({
      ...lender,
      [LIST]: () => json(200, { items: [current] }),
      "POST /api/mode-a/ma-2612-0005/sign-release": () => {
        current = { ...SALE, ...PAID, signatures: { importerBank: true, holder: false, lender: true } };
        return json(200, current);
      },
    });
    renderConsole("/releases");
    const sale = await card();
    expect(signatures(sale)[0]).toBe("SignedImporter’s bank");
    expect(sale).toHaveTextContent(
      "Release title aaaaaaaa…aaaaaa: the transaction is built and is being signed.",
    );
    const sign = within(sale).getByRole("button", { name: /^Sign the release/ });
    expect(sign).toBeEnabled();
    expect(sign).not.toHaveAccessibleDescription();
    expect(screen.queryByText("The importer’s bank has not confirmed the payment yet")).toBeNull();
    await user.click(sign);

    const dialog = await screen.findByRole("dialog", { name: "Sign the release" });
    expect(dialog).toHaveTextContent(
      "Your node will sign the release of title aaaaaaaa…aaaaaa with your bank’s one-time key. With the other signatures, the title moves to the buyer and your bank’s pledge ends. This is final on Cardano.",
    );
    const received = within(dialog).getByRole("checkbox", {
      name: "The payment of 48,500.00 USD has arrived from the importer’s bank",
    });
    const sent = within(dialog).getByRole("checkbox", {
      name: "The remainder of 13,500.00 USD has been sent to the exporter at DEMO-EXPORTER-ACC-001",
    });
    expect(received).not.toBeChecked();
    expect(sent).not.toBeChecked();
    expect(await seriousViolations(document.body)).toEqual([]);

    const submit = within(dialog).getByRole("button", { name: "Sign the release" });
    await user.click(submit);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Tick both statements before your node signs",
    );
    await user.click(received);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    await user.click(submit);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Tick both statements before your node signs",
    );
    await user.click(received);
    await user.click(sent);
    await user.click(submit);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Tick both statements before your node signs",
    );
    expect(writes(calls)).toHaveLength(0);

    await user.click(received);
    await user.click(submit);
    const outcome = (
      await screen.findByText(
        "Your node signed the release of title aaaaaaaa…aaaaaa. It is sent to Cardano once the exporter has signed too.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const posts = writes(calls);
    expect(posts).toHaveLength(1);
    expect(bodyOf(posts[0])).toEqual({ fundsReceived: true, remainderSent: true });
    expect(keyOf(posts[0])).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(posts[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);

    // Signed once: the button is gone.
    const after = await card();
    await waitFor(() => expect(signatures(after)[2]).toBe("SignedYour bank, with a one-time key"));
    expect(within(after).queryByRole("button", { name: /^Sign the release/ })).toBeNull();
  });

  it("closes the dialog and leaves focus on the result, even while the button is still there", async () => {
    const user = userEvent.setup();
    // A node whose list lags behind: the sale still reads as unsigned after the answer.
    const unsigned = { ...SALE, ...PAID };
    stubNode({
      ...lender,
      [LIST]: json(200, { items: [unsigned] }),
      "POST /api/mode-a/ma-2612-0005/sign-release": json(200, {
        ...unsigned,
        signatures: { importerBank: true, holder: true, lender: true },
      }),
    });
    renderConsole("/releases");
    const open = within(await card()).getByRole("button", { name: /^Sign the release/ });
    await user.click(open);
    const dialog = await screen.findByRole("dialog");
    for (const box of within(dialog).getAllByRole("checkbox")) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Sign the release" }));

    // The exporter had signed already, so nothing is said about waiting for it.
    const outcome = (
      await screen.findByText("Your node signed the release of title aaaaaaaa…aaaaaa.")
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());
    // Focus stays there: it is not handed back to the button a moment later.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(open).not.toHaveFocus();
    expect(outcome.parentElement).toHaveFocus();
  });

  it.each([
    [
      "the importer’s bank has not signed",
      { signatures: { importerBank: false, holder: true, lender: false } },
    ],
    ["there is no release transaction", { tx: null }],
  ])("does not let the lender sign while %s", async (_, change) => {
    stubNode({ ...lender, [LIST]: json(200, { items: [{ ...SALE, ...PAID, ...change }] }) });
    renderConsole("/releases");
    const sign = within(await card()).getByRole("button", { name: /^Sign the release/ });
    expect(sign).toBeDisabled();
    expect(sign).toHaveAccessibleDescription("The importer’s bank has not confirmed the payment yet");
  });

  it("says when the node refused to sign, and unticks nothing behind the officer's back", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...lender,
      [LIST]: json(200, { items: [{ ...SALE, ...PAID }] }),
      "POST /api/mode-a/ma-2612-0005/sign-release": problem(409, "The listing was cancelled"),
    });
    renderConsole("/releases");
    await user.click(within(await card()).getByRole("button", { name: /^Sign the release/ }));
    const dialog = await screen.findByRole("dialog");
    for (const box of within(dialog).getAllByRole("checkbox")) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Sign the release" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The release was not signed.");
    expect(screen.queryByText(/Your node signed the release/)).toBeNull();
    for (const box of within(dialog).getAllByRole("checkbox")) expect(box).toBeChecked();

    await user.click(within(dialog).getByRole("button", { name: "Sign the release" }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(keyOf(writes(calls)[0])).toBe(keyOf(writes(calls)[1]));
  });

  it("shows a released sale with its transaction and no action", async () => {
    stubNode({
      ...lender,
      [LIST]: json(200, {
        items: [
          {
            ...SALE,
            state: "released",
            signatures: { importerBank: true, holder: true, lender: true },
            tx: { status: "confirmed", txHash: HASH("9"), confirmations: { have: 3, need: 3 } },
          },
        ],
      }),
    });
    renderConsole("/releases");
    const sale = await card();
    expect(sale).toHaveTextContent("Released");
    expect(sale).toHaveTextContent(
      "The title has moved to the buyer. Your node marks the loan repaid and releases its claim on Midnight.",
    );
    expect(
      within(sale).getByRole("link", { name: "View the transaction on the Cardano explorer" }),
    ).toHaveAttribute("href", `https://preprod.cardanoscan.io/transaction/${HASH("9")}`);
    expect(signatures(sale).every((line) => line?.startsWith("Signed"))).toBe(true);
    expect(within(sale).queryByRole("button")).toBeNull();
  });

  it.each([
    ["cancelled", "The listing was cancelled. Nothing was released."],
    ["expired", "The listing ran out before every signature was there. Nothing was released."],
  ])("offers nothing on a sale that is %s", async (state, text) => {
    stubNode({ ...lender, [LIST]: json(200, { items: [{ ...SALE, ...PAID, state }] }) });
    renderConsole("/releases");
    const sale = await card();
    expect(sale).toHaveTextContent(text);
    expect(within(sale).queryByRole("button")).toBeNull();
  });

  it("says when there are no sales, and when the list could not be loaded", async () => {
    stubNode({ ...lender, [LIST]: json(200, { items: [] }) });
    const first = renderConsole("/releases");
    expect(await screen.findByRole("heading", { name: "No bank-confirmed sales" })).toBeVisible();
    expect(
      screen.getByText("A sale appears here when your bank approves its terms on the Listings page."),
    ).toBeVisible();
    first.unmount();

    stubNode({ ...lender, [LIST]: problem(500) });
    renderConsole("/releases");
    expect(await screen.findByRole("heading", { name: "The sales could not be loaded" })).toBeVisible();
  });
});

describe("Mode A releases, as the importer's bank", () => {
  it("shows the terms its node received and nothing about the loan", async () => {
    stubNode({ ...importerBank, [LIST]: json(200, { items: [BOUGHT] }) });
    renderConsole("/releases");

    const sale = await card();
    expect(sale).toHaveTextContent("Your bank is the importer’s bank: it confirms that the payment is made.");
    expect(sale).toHaveTextContent("Price48,500.00 USD");
    expect(sale).toHaveTextContent("Lender’s share35,000.00 USD");
    expect(sale).toHaveTextContent(
      "Received from the lender’s bank node, not through the platform. Your node hashed them and found the hash that is on Cardano.",
    );
    expect(signatures(sale)).toEqual([
      "WaitingYour bank, as the importer’s bank",
      "WaitingExporter (holder of the title)",
      "WaitingLender",
    ]);
    // Bank C's console has no portfolio: no link into one, no client name, and no lender's action.
    expect(within(sale).queryByRole("link", { name: /Ceylon Spice/ })).toBeNull();
    expect(sale).not.toHaveTextContent("Ceylon Spice");
    expect(sale).not.toHaveTextContent("Your bank is the lender");
    expect(within(sale).queryByRole("button", { name: /Sign the release/ })).toBeNull();
    expect(within(sale).getByRole("button", { name: /^Confirm the payment/ })).toBeEnabled();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("confirms the payment with the bank's own reference, which goes to its node only", async () => {
    const user = userEvent.setup();
    let current: object = BOUGHT;
    const { calls } = stubNode({
      ...importerBank,
      [LIST]: () => json(200, { items: [current] }),
      "POST /api/mode-a/ma-2612-0005/confirm-payment": () => {
        current = { ...BOUGHT, ...PAID };
        return json(200, current);
      },
    });
    renderConsole("/releases");
    const open = within(await card()).getByRole("button", { name: /^Confirm the payment/ });
    expect(open).toHaveTextContent("Confirm the payment for title aaaaaaaa…aaaaaa");
    await user.click(open);

    const dialog = await screen.findByRole("dialog", { name: "Confirm the payment" });
    expect(dialog).toHaveTextContent(
      "Confirm that your bank has paid 48,500.00 USD for title aaaaaaaa…aaaaaa. Your node then asks the platform for the release transaction, checks it and signs it with your bank’s member key.",
    );
    expect(dialog).toHaveTextContent("The reference is never sent to the platform.");
    const field = within(dialog).getByLabelText("Your bank’s payment reference");
    expect(field).toHaveAccessibleDescription("Kept in your bank node. Only its hash is written to Cardano.");
    expect(await seriousViolations(document.body)).toEqual([]);

    const submit = within(dialog).getByRole("button", { name: "Payment made" });
    await user.click(submit);
    expect(within(dialog).getByText("Enter your bank’s payment reference")).toBeVisible();
    expect(field).toBeInvalid();
    await user.type(field, "R".repeat(65));
    expect(within(dialog).queryByText("Enter your bank’s payment reference")).toBeNull();
    await user.click(submit);
    expect(within(dialog).getByText("Use 64 characters or fewer")).toBeVisible();
    expect(writes(calls)).toHaveLength(0);

    await user.clear(field);
    await user.type(field, " HAM-2026-778812 ");
    await user.click(submit);
    const outcome = (
      await screen.findByText(
        "Payment for title aaaaaaaa…aaaaaa confirmed. Your node signed the release with your bank’s member key.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const posts = writes(calls);
    expect(posts).toHaveLength(1);
    expect(bodyOf(posts[0])).toEqual({ paymentReference: "HAM-2026-778812" });
    expect(keyOf(posts[0])).toMatch(/^[0-9a-f-]{36}$/);
    // The reference travels in that one body: in no address, and nowhere on the page afterwards.
    expect(calls.every((call) => !call.url.includes("HAM-2026"))).toBe(true);
    expect(document.body).not.toHaveTextContent("HAM-2026-778812");

    // Confirmed once: the button is gone, and the bank's signature is there.
    const after = await card();
    await waitFor(() => expect(signatures(after)[0]).toBe("SignedYour bank, as the importer’s bank"));
    expect(within(after).queryByRole("button", { name: /Confirm the payment/ })).toBeNull();
  });

  it("says when the node refused the confirmation", async () => {
    const user = userEvent.setup();
    stubNode({
      ...importerBank,
      [LIST]: json(200, { items: [BOUGHT] }),
      "POST /api/mode-a/ma-2612-0005/confirm-payment": problem(409, "The listing was cancelled"),
    });
    renderConsole("/releases");
    await user.click(within(await card()).getByRole("button", { name: /^Confirm the payment/ }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Your bank’s payment reference"), "HAM-1");
    await user.click(within(dialog).getByRole("button", { name: "Payment made" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The payment was not confirmed.");
    expect(screen.queryByText(/Payment for title .* confirmed/)).toBeNull();
  });

  it("says the title has moved, and nothing about a loan", async () => {
    stubNode({
      ...importerBank,
      [LIST]: json(200, {
        items: [
          {
            ...BOUGHT,
            state: "released",
            signatures: { importerBank: true, holder: true, lender: true },
            tx: { status: "confirmed", txHash: HASH("9"), confirmations: { have: 3, need: 3 } },
          },
        ],
      }),
    });
    renderConsole("/releases");
    const sale = await card();
    expect(sale).toHaveTextContent("The title has moved to the buyer.");
    expect(sale).not.toHaveTextContent("loan");
    expect(within(sale).queryByRole("button")).toBeNull();
  });

  it("offers no payment while the terms are missing", async () => {
    stubNode({
      ...importerBank,
      [LIST]: json(200, { items: [{ ...BOUGHT, terms: null, termsVerified: false }] }),
    });
    renderConsole("/releases");
    const sale = await card();
    expect(sale).toHaveTextContent(
      "Your node has not received the terms of this sale from the lender’s node. Until it has, there is nothing to pay against.",
    );
    expect(within(sale).queryByRole("button")).toBeNull();
  });

  it("shows no amounts and offers no payment when the terms do not give the hash on Cardano", async () => {
    stubNode({ ...importerBank, [LIST]: json(200, { items: [{ ...BOUGHT, termsVerified: false }] }) });
    renderConsole("/releases");
    const sale = await card();
    expect(sale).toHaveTextContent(
      "The terms your node holds do not give the hash that is on Cardano. Do not pay or sign on them",
    );
    expect(sale).not.toHaveTextContent("48,500.00");
    expect(sale).not.toHaveTextContent("DEMO-EXPORTER-ACC-001");
    expect(within(sale).queryByRole("button")).toBeNull();
  });

  it("lists two signers for a title that is not pledged", async () => {
    stubNode({
      ...importerBank,
      [LIST]: json(200, {
        items: [{ ...BOUGHT, signatures: { importerBank: false, holder: false, lender: null } }],
      }),
    });
    renderConsole("/releases");
    const sale = await card();
    expect(signatures(sale)).toEqual([
      "WaitingYour bank, as the importer’s bank",
      "WaitingExporter (holder of the title)",
    ]);
    expect(sale).toHaveTextContent("This title is not pledged, so no lender signs.");
  });

  it("says what brings a sale to an importer's bank", async () => {
    stubNode({ ...importerBank, [LIST]: json(200, { items: [] }) });
    renderConsole("/releases");
    expect(await screen.findByRole("heading", { name: "No bank-confirmed sales" })).toBeVisible();
    expect(
      screen.getByText(
        "A sale appears here when a lender’s node sends your node the terms of a sale your client is buying.",
      ),
    ).toBeVisible();
  });
});
