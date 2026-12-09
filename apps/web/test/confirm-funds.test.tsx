import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { confirmBlock, ConfirmFunds } from "@/app/(portal)/exporter/listings/[id]/confirm/confirm-funds";
import { SalesList } from "@/app/(portal)/exporter/sales/sales-list";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { bankConfirmed, listing, LISTING_ID, TERMS_HASH } from "./listing-fixtures";
import { NEW_HOLDER_KEY, TITLE_ID, transaction, urlOf } from "./title-fixtures";

type Routes = Parameters<typeof stubApi>[0];

const LISTING = `GET /v1/listings/${LISTING_ID}`;
const CONFIRM = `POST /v1/listings/${LISTING_ID}/confirm-funds`;
const CONFIRMED_AT = "2026-12-09T08:30:00.000Z";

const view = () => renderApp(<ConfirmFunds id={LISTING_ID} />);
const confirmed = (calls: ReturnType<typeof stubApi>["calls"]) =>
  calls
    .filter((call) => call.key === CONFIRM)
    .map((call) => ({
      body: JSON.parse(call.init!.body as string) as unknown,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));

/** An open Mode A listing whose answers change once the funds are confirmed. */
function openListing(more: Routes = {}, afterConfirm: Record<string, unknown> = {}) {
  let done = false;
  return stubApi({
    [LISTING]: () =>
      json(200, bankConfirmed(done ? { fundsConfirmedAt: CONFIRMED_AT, ...afterConfirm } : {})),
    [CONFIRM]: () => {
      done = true;
      return json(200, { fundsConfirmedAt: CONFIRMED_AT });
    },
    ...more,
  });
}

describe("confirmBlock", () => {
  it("is due only for an open bank-confirmed listing", () => {
    expect(confirmBlock({ settlement: "bank_confirmed", status: "open" })).toBeNull();
    expect(confirmBlock({ settlement: "atomic_swap", status: "open" })).toMatch(/settles on Cardano/);
    expect(confirmBlock({ settlement: "bank_confirmed", status: "awaiting_lender" })).toMatch(
      /not listed yet/,
    );
    expect(confirmBlock({ settlement: "bank_confirmed", status: "pending" })).toMatch(/not listed yet/);
    expect(confirmBlock({ settlement: "bank_confirmed", status: "expired" })).toMatch(/expired/);
    expect(confirmBlock({ settlement: "bank_confirmed", status: "cancelled" })).toMatch(/cancelled/);
    expect(confirmBlock({ settlement: "bank_confirmed", status: "something-new" })).toMatch(/not open/);
  });
});

describe("confirming funds received", () => {
  it("shows the listing and the warning, and sends nothing until the box is ticked", async () => {
    const user = userEvent.setup();
    const { calls } = openListing();
    const { container } = view();

    const facts = within(await screen.findByRole("region", { name: "The listing" }));
    expect(facts.getByText(NEW_HOLDER_KEY)).toBeVisible();
    expect(facts.getByText("Bank C (Hamburg)")).toBeVisible();
    expect(facts.getByText(TERMS_HASH)).toBeVisible();
    expect(facts.getByText("20 Dec 2026, 09:00 UTC")).toBeVisible();
    // The terms themselves are not here: only their hash.
    expect(facts.queryByText(/tUSD-D/)).toBeNull();

    const warning = screen.getByText("Confirm only after the money is in your account.").closest("div")!;
    expect(warning).toHaveTextContent(
      "Your confirmation lets ClearShade sign the release of this title to the buyer for you. Once the release is on Cardano it cannot be undone.",
    );
    expect(screen.getByRole("link", { name: "Back to Bill SOLU2612040017" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}`,
    );

    const button = screen.getByRole("button", { name: "Confirm funds received" });
    const box = screen.getByLabelText("The buyer’s payment for this title is in my organisation’s account.");
    expect(box).not.toBeChecked();
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Tick the box above to confirm.");
    await user.click(button);
    expect(confirmed(calls)).toHaveLength(0);
    expect(await seriousViolations(container)).toEqual([]);

    await user.click(box);
    expect(button).toBeEnabled();
    await user.click(button);

    const heading = await screen.findByRole("heading", { name: "Funds confirmed" });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText(/Waiting for the buyer’s bank to ask for the release\./)).toBeVisible();
    // The confirmation is gone: it cannot be given twice.
    expect(screen.queryByRole("button", { name: "Confirm funds received" })).toBeNull();

    const sent = confirmed(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ confirmed: true });
    expect(sent[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("follows the release with the transaction progress once the buyer's bank has asked for it", async () => {
    const user = userEvent.setup();
    openListing(
      {
        "GET /v1/transactions/tx-rel": json(
          200,
          transaction("submitted", {
            id: "tx-rel",
            purpose: "confirm_release",
            confirmations: { have: 1, need: 3 },
          }),
        ),
      },
      { transactionId: "tx-rel", releaseTransactionId: "tx-rel" },
    );
    view();

    await user.click(
      await screen.findByLabelText("The buyer’s payment for this title is in my organisation’s account."),
    );
    await user.click(screen.getByRole("button", { name: "Confirm funds received" }));

    expect(
      await screen.findByText("Release title: sent to Cardano. 1 of 3 blocks have confirmed it."),
    ).toBeVisible();
    expect(screen.getByRole("list", { name: "Release title: progress" })).toBeVisible();
    expect(screen.getByText(/The buyer’s bank has asked for the release\./)).toBeVisible();
  });

  it("does not show the listing's own transaction as the release", async () => {
    // The listing's latest transaction is the one that listed it. Nothing has been released.
    stubApi({
      [LISTING]: json(200, bankConfirmed({ fundsConfirmedAt: CONFIRMED_AT, transactionId: "tx-list" })),
    });
    view();

    expect(await screen.findByRole("heading", { name: "Funds confirmed" })).toBeVisible();
    expect(screen.getByText(/Waiting for the buyer’s bank to ask for the release\./)).toBeVisible();
    expect(screen.queryByRole("list", { name: /progress/ })).toBeNull();
  });

  it("keeps one idempotency key when a failed confirmation is sent again", async () => {
    const user = userEvent.setup();
    let healthy = false;
    let done = false;
    const { calls } = stubApi({
      [LISTING]: () => json(200, bankConfirmed(done ? { fundsConfirmedAt: CONFIRMED_AT } : {})),
      [CONFIRM]: () => {
        if (!healthy) return problem(503, "service-unavailable");
        done = true;
        return json(200, { fundsConfirmedAt: CONFIRMED_AT });
      },
    });
    view();

    await user.click(
      await screen.findByLabelText("The buyer’s payment for this title is in my organisation’s account."),
    );
    await user.click(screen.getByRole("button", { name: "Confirm funds received" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your confirmation was not recorded.");
    expect(alert).toHaveTextContent("Sending again will not confirm twice.");

    healthy = true;
    await user.click(screen.getByRole("button", { name: "Confirm again" }));
    await screen.findByRole("heading", { name: "Funds confirmed" });
    const sent = confirmed(calls);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.key).toBe(sent[1]!.key);
  });

  it.each([
    ["an atomic swap", listing(), /settles on Cardano/],
    ["a sale still waiting for the lender", bankConfirmed({ status: "awaiting_lender" }), /not listed yet/],
    ["an expired offer", bankConfirmed({ status: "expired" }), /has expired/],
    ["a cancelled listing", bankConfirmed({ status: "cancelled" }), /was cancelled/],
  ])("offers no confirmation for %s", async (_, answer, reason) => {
    stubApi({ [LISTING]: json(200, answer) });
    view();
    expect(
      within(await screen.findByRole("region", { name: "Nothing to confirm" })).getByText(reason),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Confirm funds received" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("says the title is released once the sale is done", async () => {
    stubApi({
      [LISTING]: json(
        200,
        bankConfirmed({
          status: "sold",
          fundsConfirmedAt: CONFIRMED_AT,
          transactionId: "tx-rel",
          releaseTransactionId: "tx-rel",
        }),
      ),
      "GET /v1/transactions/tx-rel": json(
        200,
        transaction("confirmed", { id: "tx-rel", purpose: "confirm_release" }),
      ),
    });
    view();
    expect(await screen.findByRole("heading", { name: "Title released to the buyer" })).toBeVisible();
    expect(await screen.findByText("Release title: confirmed on Cardano.")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("says there is no such listing, and offers a retry for another failure", async () => {
    const user = userEvent.setup();
    let answer: () => Response = () => problem(404, "not-found");
    stubApi({ [LISTING]: () => answer() });
    const first = view();
    expect(await screen.findByRole("region", { name: "No such listing" })).toBeVisible();
    first.unmount();

    answer = () => problem(503, "service-unavailable", { requestId: "req-8" });
    view();
    expect(await screen.findByText("The listing could not be loaded")).toBeVisible();
    answer = () => json(200, bankConfirmed());
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Confirm funds received" })).toBeVisible();
  });
});

describe("the exporter's sales list", () => {
  it("lists each sale with what Cardano shows of it, and leads to the confirmation that is due", async () => {
    const { fetchStub } = stubApi({
      "GET /v1/listings": json(200, {
        items: [
          bankConfirmed(),
          listing({ id: "ls-2", blNumber: "SOLU2611300042", status: "sold" }),
          bankConfirmed({
            id: "ls-3",
            blNumber: "SOLU2611300050",
            status: "awaiting_lender",
            termsHash: undefined,
          }),
          bankConfirmed({ id: "ls-4", blNumber: "SOLU2611300051", fundsConfirmedAt: CONFIRMED_AT }),
        ],
      }),
    });
    const { container } = renderApp(<SalesList />);

    const table = within(await screen.findByRole("table", { name: "Sales" }));
    const [, modeA, sold, proposed, confirmedRow] = table.getAllByRole("row");
    expect(within(modeA!).getByText("Open")).toBeVisible();
    expect(within(modeA!).getByText(/^Terms hash 7e454545…/)).toBeVisible();
    expect(
      within(modeA!).getByRole("link", { name: "Confirm funds for bill SOLU2612040017" }),
    ).toHaveAttribute("href", `/exporter/listings/${LISTING_ID}/confirm`);
    expect(within(sold!).getByText("48,500 tUSD-D")).toBeVisible();
    expect(within(sold!).getByText("Sold")).toBeVisible();
    expect(within(sold!).queryByRole("link", { name: /Confirm funds/ })).toBeNull();
    expect(within(proposed!).getByText("Set by your lender")).toBeVisible();
    // Confirmed once already: not asked for again.
    expect(within(confirmedRow!).queryByRole("link", { name: /Confirm funds/ })).toBeNull();

    expect(urlOf(fetchStub.mock.calls[0]!)).toBe("/mock-api/v1/listings?seller=me");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("has an empty state", async () => {
    stubApi({ "GET /v1/listings": json(200, { items: [] }) });
    renderApp(<SalesList />);
    expect(await screen.findByText("No sales yet")).toBeVisible();
  });
});
