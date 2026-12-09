import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ExporterTitle } from "@/app/(portal)/exporter/titles/[id]/title-detail";

import { ALL_DOCUMENTS, BANK_A, BANK_B, CHECK_ID, checkSummary } from "./check-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { bankConfirmed, listing, LISTING_ID } from "./listing-fixtures";
import {
  exporterSession,
  EXPORTER,
  HOLDER_KEY,
  IMPORTER,
  titleDetail,
  TITLE_ID,
  transaction,
  TX_HASH,
  urlOf,
} from "./title-fixtures";

/* The exporter's page for one title: its documents, sale, financing requests and activity. */

type Routes = Parameters<typeof stubApi>[0];

const holder = { organisationId: EXPORTER.id, name: EXPORTER.name, keyHash: HOLDER_KEY };
const CANCEL = `POST /v1/listings/${LISTING_ID}/cancel`;
const items = (rows: unknown[]) => json(200, { items: rows });

function page(title: Record<string, unknown> = {}, more: Routes = {}) {
  return stubApi({
    "GET /v1/auth/session": json(200, exporterSession()),
    [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder, ...title })),
    "GET /v1/financing-requests": items([]),
    "GET /v1/organisations": json(200, [IMPORTER]),
    [`GET /v1/titles/${TITLE_ID}/documents`]: items([]),
    "GET /v1/checks": items([]),
    "GET /v1/listings": items([]),
    "GET /v1/events": items([]),
    ...more,
  });
}

const view = () => renderApp(<ExporterTitle id={TITLE_ID} />);
const region = async (name: string) => within(await screen.findByRole("region", { name }));

describe("the exporter's title page", () => {
  it("leads to the documents, a financing request and a listing for a title that is free", async () => {
    const { fetchStub } = page();
    const { container } = view();

    const documents = await region("Documents and check");
    expect(await documents.findByText("0 of 4 uploaded")).toBeVisible();
    expect(documents.getByText("No check has been run yet.")).toBeVisible();
    expect(documents.getByText("Off-chain")).toBeVisible();
    expect(documents.getByRole("link", { name: "Documents and check" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}/documents`,
    );

    const sale = await region("Sale");
    expect(await sale.findByText("This title is not offered for sale.")).toBeVisible();
    expect(sale.getByRole("link", { name: "List for sale" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}/listings/new`,
    );

    const financing = await region("Financing requests");
    expect(await financing.findByRole("link", { name: "Request financing" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}/financing/new`,
    );

    // The page asks for this title's own sales and activity.
    const asked = fetchStub.mock.calls.map((call) => urlOf(call));
    expect(asked).toContain(`/mock-api/v1/listings?seller=me&titleId=${TITLE_ID}`);
    expect(asked).toContain(`/mock-api/v1/events?order=desc&limit=50&titleId=${TITLE_ID}`);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("shows how many documents are stored and the latest check, with its report", async () => {
    page(
      {},
      {
        [`GET /v1/titles/${TITLE_ID}/documents`]: items(ALL_DOCUMENTS.slice(0, 3)),
        "GET /v1/checks": items([
          checkSummary({ outcome: "fail" }),
          checkSummary({ id: "chk-old", createdAt: "2026-12-04T08:00:00.000Z" }),
        ]),
      },
    );
    view();

    const documents = await region("Documents and check");
    expect(await documents.findByText("3 of 4 uploaded")).toBeVisible();
    // The newest check, not an older one that passed.
    expect(documents.getByText("Failed")).toBeVisible();
    expect(documents.queryByText("Passed")).toBeNull();
    expect(documents.getByRole("link", { name: "Open the report" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}/checks/${CHECK_ID}`,
    );
  });

  it("shows each bank asked, the kind of finance and why a bank declined, under the off-chain label", async () => {
    page(
      { status: "pledged", pledged: true },
      {
        "GET /v1/financing-requests": items([
          {
            id: "fr-2",
            titleId: TITLE_ID,
            blNumber: "SOLU2612040017",
            bank: BANK_B,
            instrument: "invoice",
            status: "declined",
            reasonCode: "already_financed",
            createdAt: "2026-12-06T09:00:00.000Z",
          },
          {
            id: "fr-1",
            titleId: TITLE_ID,
            blNumber: "SOLU2612040017",
            bank: BANK_A,
            instrument: "title",
            status: "pledged",
            createdAt: "2026-12-05T09:00:00.000Z",
          },
        ]),
      },
    );
    view();

    const financing = await region("Financing requests");
    const [declined, pledged] = await financing.findAllByRole("listitem");
    expect(within(declined!).getByText("You asked Bank B (Colombo) for financing")).toBeVisible();
    expect(within(declined!).getByText("Declined")).toBeVisible();
    expect(within(declined!).getByText(/Invoice finance\./)).toBeVisible();
    expect(
      within(declined!).getByText("The bank found that this shipment is already financed."),
    ).toBeVisible();
    expect(within(pledged!).getByText("Financed: title pledged")).toBeVisible();
    expect(financing.getByText("Off-chain")).toBeVisible();

    // The pledge on Cardano names no bank.
    const onChain = await region("On Cardano");
    expect(onChain.queryByText(/Bank/)).toBeNull();
  });

  it("lists the title's activity with where each record lives", async () => {
    page(
      {},
      {
        "GET /v1/events": items([
          {
            id: "ev-2",
            type: "check.completed",
            at: "2026-12-05T08:00:00.000Z",
            titleId: TITLE_ID,
            blNumber: "SOLU2612040017",
          },
          {
            id: "ev-1",
            type: "title.issued",
            at: "2026-12-04T09:04:00.000Z",
            titleId: TITLE_ID,
            blNumber: "SOLU2612040017",
            txHash: TX_HASH,
          },
        ]),
      },
    );
    view();

    const activity = await region("Activity");
    const [check, issued] = await activity.findAllByRole("listitem");
    expect(within(check!).getByText("Document check completed for bill SOLU2612040017")).toBeVisible();
    expect(within(check!).getByText("Off-chain")).toBeVisible();
    expect(within(issued!).getByText("Public on Cardano")).toBeVisible();
    expect(within(issued!).getByRole("link", { name: /View transaction/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${TX_HASH}`,
    );
    // On the title's own page a row does not link back to the title.
    expect(activity.getAllByRole("link")).toHaveLength(1);
  });

  it("falls back to the title's on-chain history when the activity cannot be read", async () => {
    page({}, { "GET /v1/events": problem(503, "service-unavailable") });
    view();

    const activity = await region("Activity");
    expect(await activity.findByRole("alert")).toHaveTextContent("The activity could not be loaded.");
    const timeline = await region("Timeline");
    expect(timeline.getByText("Issued")).toBeVisible();
  });

  it("shows an open Mode A listing with the way to confirm the funds", async () => {
    page({ status: "listed", listed: true }, { "GET /v1/listings": items([bankConfirmed()]) });
    view();

    const sale = await region("Sale");
    expect(
      await sale.findByText("Listed on Cardano. Confirm here once the buyer’s payment is in your account."),
    ).toBeVisible();
    expect(sale.getByText("Bank C (Hamburg)")).toBeVisible();
    expect(sale.getByText(/Only this hash of the terms is on Cardano\./)).toBeVisible();
    expect(sale.getByRole("link", { name: "Confirm funds received" })).toHaveAttribute(
      "href",
      `/exporter/listings/${LISTING_ID}/confirm`,
    );
    expect(sale.getByRole("button", { name: "Cancel listing" })).toBeEnabled();
    expect(sale.queryByRole("link", { name: "List for sale" })).toBeNull();
  });

  it("cancels a listing only after a confirmation, then follows the transaction", async () => {
    const user = userEvent.setup();
    const { calls } = page(
      { status: "listed", listed: true },
      {
        "GET /v1/listings": items([listing()]),
        [CANCEL]: json(202, { transactionId: "tx-c" }),
        "GET /v1/transactions/tx-c": json(
          200,
          transaction("signed", { id: "tx-c", purpose: "cancel_listing" }),
        ),
      },
    );
    view();

    const sale = await region("Sale");
    expect(await sale.findByText("48,500 tUSD-D")).toBeVisible();
    await user.click(sale.getByRole("button", { name: "Cancel listing" }));

    const dialog = within(await screen.findByRole("alertdialog", { name: "Cancel this listing?" }));
    // Nothing is sent by opening the dialog, or by backing out of it.
    await user.click(dialog.getByRole("button", { name: "Keep the listing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.filter((call) => call.key === CANCEL)).toHaveLength(0);

    await user.click(sale.getByRole("button", { name: "Cancel listing" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel the listing" }),
    );

    expect(
      await screen.findByText("Cancel listing: the transaction is signed and is being sent to Cardano."),
    ).toBeVisible();
    const sent = calls.filter((call) => call.key === CANCEL);
    expect(sent).toHaveLength(1);
    expect(new Headers(sent[0]!.init!.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("withdraws a sale that still waits for the lender without a transaction, and holds the transfer back", async () => {
    const user = userEvent.setup();
    let withdrawn = false;
    const proposal = bankConfirmed({ status: "awaiting_lender", pledged: true, termsHash: undefined });
    const { calls } = page(
      { status: "pledged", pledged: true },
      {
        "GET /v1/listings": () => items([withdrawn ? { ...proposal, status: "cancelled" } : proposal]),
        [CANCEL]: () => {
          withdrawn = true;
          return json(200, {});
        },
      },
    );
    view();

    const sale = await region("Sale");
    expect(
      await sale.findByText("Waiting for your lender to approve the terms. Nothing is on Cardano yet."),
    ).toBeVisible();
    expect(sale.getByText("A proposal, off-chain. Nothing is on Cardano yet.")).toBeVisible();
    expect(sale.getByText("Your lender sends the hash of the agreed terms when it approves.")).toBeVisible();
    // The title on Cardano does not show the proposal, so the page holds the transfer back itself.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Transfer" })).toHaveAccessibleDescription(
        /A sale of this title is waiting for your lender\./,
      ),
    );

    await user.click(sale.getByRole("button", { name: "Withdraw the sale" }));
    await user.click(
      within(await screen.findByRole("alertdialog", { name: "Withdraw this sale?" })).getByRole("button", {
        name: "Withdraw the sale",
      }),
    );

    expect(await sale.findByText("The listing was cancelled.")).toBeVisible();
    expect(calls.filter((call) => call.key === CANCEL)).toHaveLength(1);
    // No transaction was made, so none is followed.
    expect(screen.queryByRole("region", { name: "Transaction progress" })).toBeNull();
    expect(await sale.findByRole("link", { name: "List for sale" })).toBeVisible();
  });

  it("offers no cancellation once the funds are confirmed", async () => {
    page(
      { status: "listed", listed: true },
      { "GET /v1/listings": items([bankConfirmed({ fundsConfirmedAt: "2026-12-09T08:30:00.000Z" })]) },
    );
    view();

    const sale = await region("Sale");
    expect(await sale.findByRole("link", { name: "Follow the release" })).toHaveAttribute(
      "href",
      `/exporter/listings/${LISTING_ID}/confirm`,
    );
    expect(sale.queryByRole("button", { name: "Cancel listing" })).toBeNull();
    expect(sale.queryByRole("link", { name: "Confirm funds received" })).toBeNull();
  });

  it("says why a cancellation failed, and keeps the idempotency key for the retry", async () => {
    const user = userEvent.setup();
    let healthy = false;
    const { calls } = page(
      { status: "listed", listed: true },
      {
        "GET /v1/listings": items([listing()]),
        [CANCEL]: () =>
          healthy ? json(202, { transactionId: "tx-c" }) : problem(503, "service-unavailable"),
        "GET /v1/transactions/tx-c": json(
          200,
          transaction("signed", { id: "tx-c", purpose: "cancel_listing" }),
        ),
      },
    );
    view();

    const sale = await region("Sale");
    await user.click(await sale.findByRole("button", { name: "Cancel listing" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel the listing" }),
    );
    expect(await sale.findByRole("alert")).toHaveTextContent("The listing was not cancelled.");

    healthy = true;
    await user.click(sale.getByRole("button", { name: "Try again: cancel the listing" }));
    await screen.findByText("Cancel listing: the transaction is signed and is being sent to Cardano.");
    const keys = calls
      .filter((call) => call.key === CANCEL)
      .map((call) => new Headers(call.init!.headers).get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("offers a past holder nothing to start", async () => {
    page(
      { holder: { organisationId: IMPORTER.id, name: IMPORTER.name } },
      { "GET /v1/listings": items([listing({ status: "sold" })]) },
    );
    view();

    const sale = await region("Sale");
    expect(await sale.findByText("Sold. The buyer now holds the title.")).toBeVisible();
    expect(sale.queryByRole("link", { name: "List for sale" })).toBeNull();
    const financing = await region("Financing requests");
    await financing.findByText("You have not asked a bank to finance this shipment.");
    expect(financing.queryByRole("link", { name: "Request financing" })).toBeNull();
  });
});
