import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { formatAmount } from "../src/format";

import {
  BANK_A,
  HASH,
  json,
  LOAN,
  problem,
  renderConsole,
  SAGA,
  seriousViolations,
  SESSION,
  stubNode,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };

const CLAIM_ONLY = {
  ...LOAN,
  id: "ln-2612-0003",
  exporter: "Southern Coconut Mills (Pvt) Ltd",
  clientRef: "SCM-2026-031",
  collateral: "claim_only",
  titleState: "active",
  amount: "18500.00",
  tenorDays: 45,
  enforceableAfter: null,
};
const REPAID = { ...LOAN, id: "ln-2611-0042", titleState: "active", state: "repaid", claimState: "released" };
const REPAID_TIMELINE = [
  { kind: "approved", at: "2026-11-19T08:30:00.000Z", tx: null },
  { kind: "claim_registered", at: "2026-11-19T08:30:04.000Z", tx: { chain: "midnight", hash: HASH("1") } },
  { kind: "pledged", at: "2026-11-19T08:30:17.000Z", tx: { chain: "cardano", hash: HASH("2") } },
  { kind: "listed", at: "2026-12-03T08:30:00.000Z", tx: { chain: "cardano", hash: HASH("3") } },
  { kind: "payment_received", at: "2026-12-04T08:30:00.000Z", tx: { chain: "cardano", hash: HASH("4") } },
  { kind: "deposit_burned", at: "2026-12-04T08:30:40.000Z", tx: { chain: "cardano", hash: HASH("5") } },
  { kind: "repaid", at: "2026-12-04T08:31:00.000Z", tx: null },
  { kind: "claim_released", at: "2026-12-04T08:32:00.000Z", tx: { chain: "midnight", hash: HASH("6") } },
];

describe("formatAmount", () => {
  it.each([
    ["35000.00", "35,000.00 USD"],
    ["999", "999.00 USD"],
    ["1000", "1,000.00 USD"],
    ["999999999999.99", "999,999,999,999.99 USD"],
    ["0.50", "0.50 USD"],
  ])("writes %s as %s", (value, text) => {
    expect(formatAmount(value, "USD")).toBe(text);
  });
});

describe("the portfolio", () => {
  it("lists every loan, with or without a pledge, and says the figures stay in the bank", async () => {
    stubNode({ ...base, "GET /api/portfolio": json(200, { items: [LOAN, CLAIM_ONLY, REPAID] }) });
    renderConsole("/portfolio");

    const table = await screen.findByRole("table", { name: "Loans" });
    const [, pledged, claimOnly, repaid] = within(table).getAllByRole("row");
    expect(pledged).toHaveTextContent("Claim and pledge");
    expect(pledged).toHaveTextContent("35,000.00 USD");
    expect(pledged).toHaveTextContent("60 days");
    expect(pledged).toHaveTextContent("11 Feb 2027");
    expect(pledged).toHaveTextContent("11 Mar 2027");
    expect(pledged).toHaveTextContent("Pledged");
    expect(within(pledged!).getByRole("link", { name: "Ceylon Spice Exports (Pvt) Ltd" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
    expect(claimOnly).toHaveTextContent("Claim only");
    expect(claimOnly).toHaveTextContent("Nothing to enforce");
    expect(claimOnly).toHaveTextContent("Active");
    expect(repaid).toHaveTextContent("Repaid");

    expect(screen.getByText("Clients, amounts and tenors are never sent to the platform.")).toBeVisible();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("says when there are no loans, and when the list could not be loaded", async () => {
    stubNode({ ...base, "GET /api/portfolio": json(200, { items: [] }) });
    const first = renderConsole("/portfolio");
    expect(await screen.findByRole("heading", { name: "No loans yet" })).toBeVisible();
    first.unmount();

    stubNode({ ...base, "GET /api/portfolio": problem(500) });
    renderConsole("/portfolio");
    expect(await screen.findByRole("heading", { name: "The portfolio could not be loaded" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  });
});

describe("a loan", () => {
  it("shows a repaid loan and its released claim, each with its explorer link", async () => {
    const { calls } = stubNode({
      ...base,
      "GET /api/loans/ln-2611-0042": json(200, { loan: REPAID, sagaId: "saga-1", timeline: REPAID_TIMELINE }),
    });
    renderConsole("/portfolio/ln-2611-0042");

    expect(
      await screen.findByRole("heading", { name: "Loan to Ceylon Spice Exports (Pvt) Ltd" }),
    ).toBeVisible();
    const loan = screen.getByRole("region", { name: "Loan" });
    expect(within(loan).getByText("Repaid")).toBeVisible();
    // What settled it: the buyer's payment on Cardano.
    expect(within(loan).getByRole("link", { name: /Cardano transaction 44444444…444444/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${HASH("4")}`,
    );
    const claim = screen.getByRole("region", { name: "Claim in the financing registry" });
    expect(within(claim).getByText("Released")).toBeVisible();
    expect(within(claim).getByRole("link", { name: /Midnight transaction 66666666…666666/ })).toHaveAttribute(
      "href",
      `https://preview.midnightexplorer.com/transactions/${HASH("6")}`,
    );
    expect(within(claim).getByText(/any member bank can lend on it again/)).toBeVisible();

    const events = within(screen.getByRole("list", { name: "Events of this loan" })).getAllByRole("listitem");
    expect(events.map((event) => event.textContent)).toEqual([
      expect.stringContaining("Loan approved by an officer"),
      expect.stringContaining("Claim registered on Midnight"),
      expect.stringContaining("Title pledged on Cardano to a one-time key of your bank"),
      expect.stringContaining("Title listed for sale with your bank’s approval"),
      expect.stringContaining("Buyer’s payment received at your bank’s one-time address"),
      expect.stringContaining("Deposit tokens (tUSD-D) burned"),
      expect.stringContaining("Loan marked repaid"),
      expect.stringContaining("Claim released on Midnight"),
    ]);
    expect(
      within(events[5]!).getByRole("link", { name: /Cardano transaction 55555555…555555/ }),
    ).toBeVisible();
    expect(within(events[6]!).queryByRole("link")).toBeNull();

    // The saga describes the loan as it was made. A repaid loan does not show it, and never asks for it.
    expect(screen.queryByRole("list", { name: "Steps of this loan" })).toBeNull();
    expect(calls.some((call) => call.url.includes("/api/sagas/"))).toBe(false);
    expect(document.title).toBe("Loan · Bank A (Colombo)");
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("shows an active loan with its terms, its live claim and how it was made", async () => {
    stubNode({
      ...base,
      "GET /api/loans/ln-2612-0017": json(200, {
        loan: LOAN,
        sagaId: "saga-1",
        timeline: REPAID_TIMELINE.slice(0, 3),
      }),
      "GET /api/sagas/saga-1": json(200, {
        ...SAGA,
        state: "completed",
        step: 11,
        loanId: LOAN.id,
        claimTxHash: HASH("1"),
        pledge: { status: "confirmed", txHash: HASH("2") },
      }),
    });
    renderConsole("/portfolio/ln-2612-0017");

    const terms = await screen.findByRole("region", { name: "Terms" });
    expect(terms).toHaveTextContent("CSE-2026-014");
    expect(terms).toHaveTextContent("35,000.00 USD");
    expect(terms).toHaveTextContent("60 days");
    expect(terms).toHaveTextContent("Claim and pledge");
    expect(terms).toHaveTextContent("11 Feb 2027");
    expect(terms).toHaveTextContent(HASH("a"));
    expect(within(terms).getByText("Pledged")).toBeVisible();

    const loan = screen.getByRole("region", { name: "Loan" });
    expect(within(loan).getByText("Active")).toBeVisible();
    expect(within(loan).queryByRole("link")).toBeNull();
    const claim = screen.getByRole("region", { name: "Claim in the financing registry" });
    expect(within(claim).getByText("Live")).toBeVisible();
    expect(within(claim).getByText(/The claim expires on 11 Mar 2027/)).toBeVisible();
    expect(within(claim).queryByRole("link")).toBeNull();

    expect(await screen.findByRole("list", { name: "Steps of this loan" })).toBeVisible();
    // On the loan's own page the saga does not link to the loan.
    expect(screen.queryByRole("link", { name: "Open the loan in the portfolio" })).toBeNull();
  });

  it("says a claim-only loan has nothing to enforce, and a paper bill has no title", async () => {
    stubNode({
      ...base,
      "GET /api/loans/ln-2612-0003": json(200, {
        loan: { ...CLAIM_ONLY, titleId: null, titleState: null },
        sagaId: null,
        timeline: [],
      }),
    });
    renderConsole("/portfolio/ln-2612-0003");

    const terms = await screen.findByRole("region", { name: "Terms" });
    expect(terms).toHaveTextContent("No date: a claim-only loan locks nothing on Cardano");
    expect(terms).toHaveTextContent("No title: the bill of lading is on paper");
    expect(screen.getByText("Your node has recorded nothing for this loan yet.")).toBeVisible();
  });

  it("says when the bank has no such loan, and never asks the node for an unsafe ID", async () => {
    const { calls } = stubNode({ ...base, "GET /api/loans/ln-0000": problem(404) });
    const first = renderConsole("/portfolio/ln-0000");
    expect(await screen.findByRole("heading", { name: "Your bank has no loan with this ID" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to the portfolio" })).toHaveAttribute("href", "/portfolio");
    first.unmount();

    const second = renderConsole("/portfolio/..%2F..%2Fv1%2Ftitles");
    expect(await screen.findByRole("heading", { name: "The loan could not be loaded" })).toBeVisible();
    expect(calls.every((call) => !call.url.includes("v1"))).toBe(true);
    second.unmount();

    // An ID that would stay under /api/ but add a query of its own is not an ID either.
    renderConsole("/portfolio/ln-0000%3Fstatus%3Dall");
    expect(await screen.findByRole("heading", { name: "The loan could not be loaded" })).toBeVisible();
    expect(calls.every((call) => !call.url.includes("status"))).toBe(true);
  });
});
