import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { FinancingRequestSchema, type ApprovalResult } from "../src/api/financing";
import { setCsrfToken } from "../src/api/client";
import { ApproveForm, previewDates, readApproval } from "../src/financing/approve-form";

import { bodyOf, HASH, json, problem, renderPart, REQUEST, seriousViolations, stubNode } from "./helpers";

// Wednesday 9 December 2026, 12:00 UTC.
const NOW = Date.UTC(2026, 11, 9, 12);
const now = () => NOW;
const request = FinancingRequestSchema.parse(REQUEST);
const RESULT = {
  sagaId: "saga-1",
  enforceableAfter: "2027-02-11T00:00:00.000Z",
  claimExpiresAt: "2027-03-11T00:00:00.000Z",
};
const APPROVE = "POST /api/inbox/fr-2612-0017/approve";

const VALUES = {
  collateral: "claim_and_pledge" as const,
  amount: "35000",
  currency: "USD",
  tenorDays: "60",
  clientRef: "CSE-0042",
  terms: "",
};

async function fill(user: ReturnType<typeof userEvent.setup>, change: Partial<typeof VALUES> = {}) {
  const values = { ...VALUES, ...change };
  await user.type(screen.getByLabelText("Amount"), values.amount);
  await user.type(screen.getByLabelText("Tenor in days"), values.tenorDays);
  await user.type(screen.getByLabelText("Client reference"), values.clientRef);
}

const keyOf = (call: { init: RequestInit | undefined } | undefined) =>
  new Headers(call?.init?.headers).get("idempotency-key");

describe("previewDates", () => {
  it("rounds both dates up to a whole week, counted from the Unix epoch (a Thursday)", () => {
    // 60 days on is Sunday 7 February 2027; 90 days on is Tuesday 9 March 2027.
    const { enforceableAfter, claimExpiresAt } = previewDates(NOW, 60);
    expect(new Date(enforceableAfter).toISOString()).toBe("2027-02-11T00:00:00.000Z");
    expect(new Date(claimExpiresAt).toISOString()).toBe("2027-03-11T00:00:00.000Z");
  });
});

describe("readApproval", () => {
  it.each([
    ["35000", "35000.00"],
    ["35,000", "35000.00"],
    ["35 000.5", "35000.50"],
    ["0012.34", "12.34"],
  ])("writes the amount %s as %s", (typed, sent) => {
    const read = readApproval({ ...VALUES, amount: typed }, NOW);
    expect("approval" in read && read.approval.amount).toBe(sent);
  });

  it.each([
    ["", "Enter the loan amount"],
    ["abc", "Enter an amount in figures, like 35000 or 35000.50"],
    ["35000.123", "Enter an amount in figures, like 35000 or 35000.50"],
    ["-5", "Enter an amount in figures, like 35000 or 35000.50"],
    ["0", "The amount must be more than zero"],
    ["0.00", "The amount must be more than zero"],
    ["0.50", "Enter an amount of at least 1"],
  ])("refuses the amount %j", (typed, message) => {
    const read = readApproval({ ...VALUES, amount: typed }, NOW);
    expect("errors" in read && read.errors.amount).toBe(message);
  });

  it.each([
    ["", "Enter the tenor in days"],
    ["0", "Enter a whole number of days, like 60"],
    ["2.5", "Enter a whole number of days, like 60"],
    ["sixty", "Enter a whole number of days, like 60"],
    ["340", "Choose a shorter tenor: the claim would outlast the one year a claim can live"],
  ])("refuses the tenor %j", (typed, message) => {
    const read = readApproval({ ...VALUES, tenorDays: typed }, NOW);
    expect("errors" in read && read.errors.tenorDays).toBe(message);
  });

  it("accepts the longest tenor whose claim still ends within a year", () => {
    expect("approval" in readApproval({ ...VALUES, tenorDays: "320" }, NOW)).toBe(true);
  });
});

describe("the approval form", () => {
  it("names every field that is wrong, moves to the first, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({});
    renderPart(<ApproveForm request={request} onApproved={vi.fn()} now={now} />);

    await user.click(screen.getByRole("button", { name: "Approve the loan" }));
    expect(screen.getByText("Enter the loan amount")).toBeVisible();
    expect(screen.getByText("Enter the tenor in days")).toBeVisible();
    expect(screen.getByText("Enter your bank’s reference for this client")).toBeVisible();
    expect(screen.getByLabelText("Amount")).toHaveFocus();
    expect(screen.getByLabelText("Amount")).toHaveAttribute("aria-invalid", "true");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls).toHaveLength(0);
    expect(await seriousViolations(document.body)).toEqual([]);

    await user.type(screen.getByLabelText("Amount"), "1");
    expect(screen.queryByText("Enter the loan amount")).toBeNull();
  });

  it("previews the two dates from the tenor, and no enforcement date for a claim-only loan", async () => {
    const user = userEvent.setup();
    stubNode({});
    renderPart(<ApproveForm request={request} onApproved={vi.fn()} now={now} />);

    expect(screen.getByText("Preview: your node computes the final values")).toBeVisible();
    expect(screen.getByText(/Enter the tenor to see/)).toBeVisible();

    await user.type(screen.getByLabelText("Tenor in days"), "60");
    expect(screen.getByText("Claim expires on Midnight").nextElementSibling).toHaveTextContent("11 Mar 2027");
    expect(screen.getByText("Enforceable on Cardano after").nextElementSibling).toHaveTextContent(
      "11 Feb 2027",
    );

    await user.click(screen.getByRole("radio", { name: /Claim only/ }));
    expect(screen.getByText("Enforceable on Cardano after").nextElementSibling).toHaveTextContent(
      "No date: a claim-only loan locks nothing on Cardano",
    );
    expect(screen.getByText("Claim expires on Midnight").nextElementSibling).toHaveTextContent("11 Mar 2027");
  });

  it("asks before it starts, then sends the loan to its own node once", async () => {
    const user = userEvent.setup();
    setCsrfToken("csrf-for-this-test");
    const onApproved = vi.fn<(result: ApprovalResult) => void>();
    const { calls } = stubNode({ [APPROVE]: json(200, RESULT) });
    renderPart(<ApproveForm request={request} onApproved={onApproved} now={now} />);

    await fill(user);
    await user.type(screen.getByLabelText("Internal notes (optional)"), "Net 60, sector limit checked");
    await user.click(screen.getByRole("button", { name: "Approve the loan" }));

    const dialog = await screen.findByRole("alertdialog", { name: "Approve this loan?" });
    expect(dialog).toHaveTextContent("register a claim on this shipment on Midnight");
    expect(dialog).toHaveTextContent(
      `title ${HASH("a").slice(0, 8)}…${HASH("a").slice(-6)} pledged on Cardano`,
    );
    expect(dialog).toHaveTextContent("The amount of 35000.00 USD stays in your bank node.");
    expect(calls).toHaveLength(0);

    await user.click(within(dialog).getByRole("button", { name: "Approve and start" }));
    await waitFor(() => expect(onApproved).toHaveBeenCalledWith(RESULT));

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/inbox/fr-2612-0017/approve");
    expect(bodyOf(calls[0])).toEqual({
      collateral: "claim_and_pledge",
      amount: "35000.00",
      currency: "USD",
      tenorDays: 60,
      clientRef: "CSE-0042",
      terms: "Net 60, sector limit checked",
    });
    expect(keyOf(calls[0])).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(calls[0]?.init?.headers).get("x-csrf-token")).toBe("csrf-for-this-test");
  });

  it("sends nothing when the officer goes back from the question", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({});
    renderPart(<ApproveForm request={request} onApproved={vi.fn()} now={now} />);
    await fill(user);
    await user.click(screen.getByRole("button", { name: "Approve the loan" }));
    await user.click(await screen.findByRole("button", { name: "Go back" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls).toHaveLength(0);
    expect(screen.getByLabelText("Amount")).toHaveValue("35000");
    // Focus is back where the officer was, not lost at the top of the page.
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve the loan" })).toHaveFocus());
  });

  it("keeps one idempotency key when a failed approval is sent again, and a new one for a changed loan", async () => {
    const user = userEvent.setup();
    let broken = true;
    const onApproved = vi.fn();
    const { calls } = stubNode({ [APPROVE]: () => (broken ? problem(503) : json(200, RESULT)) });
    renderPart(<ApproveForm request={request} onApproved={onApproved} now={now} />);

    const approve = async () => {
      await user.click(screen.getByRole("button", { name: "Approve the loan" }));
      await user.click(await screen.findByRole("button", { name: "Approve and start" }));
    };

    await fill(user);
    await approve();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The loan was not approved.");
    expect(alert).toHaveTextContent("Nothing was changed");
    expect(onApproved).not.toHaveBeenCalled();

    await approve();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(keyOf(calls[1])).toBe(keyOf(calls[0]));

    await user.clear(screen.getByLabelText("Amount"));
    await user.type(screen.getByLabelText("Amount"), "36000");
    broken = false;
    await approve();
    await waitFor(() => expect(onApproved).toHaveBeenCalledWith(RESULT));
    expect(calls).toHaveLength(3);
    expect(keyOf(calls[2])).not.toBe(keyOf(calls[0]));
  });

  it("offers only a claim-only loan for a request without a title", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ [APPROVE]: json(200, { ...RESULT, enforceableAfter: null }) });
    renderPart(<ApproveForm request={{ ...request, titleId: null }} onApproved={vi.fn()} now={now} />);

    expect(screen.getByRole("radio", { name: /Claim and pledge/ })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Claim only/ })).toBeChecked();
    expect(screen.getByText("This request has no title, so there is nothing to pledge.")).toBeVisible();

    await fill(user);
    await user.click(screen.getByRole("button", { name: "Approve the loan" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("The title will not be locked");
    expect(dialog).not.toHaveTextContent("pledged on Cardano");
    await user.click(within(dialog).getByRole("button", { name: "Approve and start" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(bodyOf(calls[0]).collateral).toBe("claim_only");
  });

  it("starts an invoice-finance request as claim only, and lets the officer choose a pledge", () => {
    stubNode({});
    renderPart(
      <ApproveForm request={{ ...request, kind: "invoice_finance" }} onApproved={vi.fn()} now={now} />,
    );
    expect(screen.getByRole("radio", { name: /Claim only/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Claim and pledge/ })).toBeEnabled();
  });
});
