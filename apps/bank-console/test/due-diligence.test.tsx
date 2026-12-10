import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { RegistryResultSchema } from "../src/api/financing";

import {
  ALL_CLEAR,
  bodyOf,
  AT,
  BANK_A,
  BANK_B,
  CHECKS,
  HASH,
  json,
  OFFICER,
  problem,
  renderConsole,
  REQUEST,
  SAGA,
  seriousViolations,
  SESSION,
  stubNode,
} from "./helpers";

const base = (config = BANK_A) => ({
  "GET /api/config": json(200, config),
  "GET /api/me": json(200, SESSION),
});
const PATH = "GET /api/inbox/fr-2612-0017/due-diligence";

const rows = () =>
  within(screen.getByRole("table", { name: "Due-diligence checks" }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent);

describe("the registry's answer", () => {
  it("is read as one word and the time of the check, whatever else the node sends", () => {
    const said = {
      result: "already_financed",
      checkedAt: AT,
      lender: "Bank A (Colombo)",
      registeredAt: "2026-12-01T10:00:00.000Z",
      expiresAt: "2027-03-11T00:00:00.000Z",
      ownerCommitment: HASH("d"),
    };
    expect(RegistryResultSchema.parse(said)).toEqual({ result: "already_financed", checkedAt: AT });
  });
});

describe("a financing request", () => {
  it("shows every check as passed and the shipment as not financed, then offers approval", async () => {
    stubNode({ ...base(), [PATH]: json(200, ALL_CLEAR) });
    renderConsole("/inbox/fr-2612-0017");

    expect(await screen.findByRole("heading", { name: "Financing request" })).toBeVisible();
    expect(screen.getByText("Ceylon Spice Exports (Pvt) Ltd")).toBeVisible();
    expect(screen.getByText(HASH("a"))).toBeVisible();

    const text = rows();
    expect(text).toHaveLength(6);
    expect(text.every((row) => row?.includes("Passed"))).toBe(true);
    expect(text[0]).toContain("The title is Active on Cardano");
    expect(text[0]).toContain("Read at block 3,402,118");
    expect(text[1]).toContain("Carrier code SOLU");
    expect(text[3]).toContain("The bill number in the request matches the carrier’s commitment on Cardano");
    expect(text[4]).toContain("Report hash bbbbbbbb…bbbbbb");
    expect(text[5]).toContain("Not financed: no member bank has a live claim on this shipment");
    // Where each row comes from: the chain rows are public, the registry's answer is the bank's own.
    expect(text[0]).toContain("Public on Cardano");
    expect(text[4]).toContain("Off-chain");
    expect(text[5]).toContain("Private to your bank");

    expect(screen.getByRole("heading", { name: "Approve the loan" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Decline this request" })).toBeVisible();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it.each(CHECKS.map((check) => check.id))("does not offer approval when %s fails", async (id) => {
    const checks = CHECKS.map((check) => (check.id === id ? { ...check, result: "fail" } : check));
    stubNode({ ...base(), [PATH]: json(200, { ...ALL_CLEAR, checks }) });
    renderConsole("/inbox/fr-2612-0017");

    expect(await screen.findByText(/Approval is not offered: not every check passed/)).toBeVisible();
    expect(rows().filter((row) => row?.includes("Failed"))).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(screen.getByRole("button", { name: "Decline this request" })).toBeVisible();
  });

  it("does not offer approval when a check could not be made, or the registry could not be read", async () => {
    const checks = CHECKS.map((check, index) => (index === 0 ? { ...check, result: "unknown" } : check));
    stubNode({ ...base(), [PATH]: json(200, { ...ALL_CLEAR, checks }) });
    const first = renderConsole("/inbox/fr-2612-0017");
    expect(await screen.findByText("Your node could not read the title from Cardano")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    first.unmount();

    stubNode({
      ...base(),
      [PATH]: json(200, { ...ALL_CLEAR, registry: { result: "unknown", checkedAt: AT } }),
    });
    renderConsole("/inbox/fr-2612-0017");
    expect(
      await screen.findByText("Your node could not read the financing registry on Midnight"),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
  });

  it("says only that a member bank has financed the shipment, and shows nothing else about the claim", async () => {
    // A node that said too much. None of it may reach the screen.
    const registry = {
      result: "already_financed",
      checkedAt: AT,
      lender: "Bank A (Colombo)",
      registeredAt: "2026-12-01T10:00:00.000Z",
      expiresAt: "2027-03-11T00:00:00.000Z",
      ownerCommitment: HASH("d"),
      tenorDays: 67,
    };
    stubNode({
      ...base(BANK_B),
      [PATH]: json(200, { request: { ...REQUEST, kind: "invoice_finance" }, checks: CHECKS, registry }),
    });
    renderConsole("/inbox/fr-2612-0017");

    expect(await screen.findByRole("heading", { name: "Already financed by a member bank" })).toBeVisible();
    expect(screen.getByText("ClearShade cannot tell you which bank. Decline this request.")).toBeVisible();
    expect(rows().at(-1)).toContain("Already financed by a member bank");

    const page = document.body.textContent ?? "";
    for (const secret of ["Bank A", "1 Dec 2026", "11 Mar 2027", "2027", "dddddddd", "67"])
      expect(page).not.toContain(secret);

    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(screen.queryByLabelText("Amount")).toBeNull();
    expect(screen.getByRole("button", { name: "Decline this request" })).toBeVisible();
  });

  it("lets an officer without the approver role read, and offers no decision", async () => {
    stubNode({
      ...base(),
      "GET /api/me": json(200, { ...SESSION, officer: { ...OFFICER, role: "officer" } }),
      [PATH]: json(200, ALL_CLEAR),
    });
    renderConsole("/inbox/fr-2612-0017");

    expect(
      await screen.findByText(/Only an officer with the approver role can approve or decline/),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline this request" })).toBeNull();
    expect(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  });

  it("asks the node to check again", async () => {
    const user = userEvent.setup();
    let financed = false;
    const { calls } = stubNode({
      ...base(),
      [PATH]: () =>
        json(200, {
          ...ALL_CLEAR,
          registry: { result: financed ? "already_financed" : "free", checkedAt: AT },
        }),
    });
    renderConsole("/inbox/fr-2612-0017");
    await screen.findByRole("heading", { name: "Approve the loan" });

    financed = true;
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByRole("heading", { name: "Already financed by a member bank" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(calls.filter((call) => call.key === PATH)).toHaveLength(2);
  });

  it("declines with a reason, once, and keeps the reason out of the address", async () => {
    const user = userEvent.setup();
    let declined = false;
    const { calls } = stubNode({
      ...base(),
      [PATH]: () =>
        json(200, {
          ...ALL_CLEAR,
          request: { ...REQUEST, status: declined ? "declined" : "awaiting_decision" },
        }),
      "POST /api/inbox/fr-2612-0017/decline": () => {
        declined = true;
        return json(204, undefined);
      },
    });
    renderConsole("/inbox/fr-2612-0017");
    await user.click(await screen.findByRole("button", { name: "Decline this request" }));

    const dialog = await screen.findByRole("dialog", { name: "Decline this request" });
    await user.click(within(dialog).getByRole("button", { name: "Decline" }));
    expect(within(dialog).getByText("Enter the reason for declining")).toBeVisible();
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);

    await user.type(within(dialog).getByLabelText("Reason"), "Outside our sector limits");
    await user.click(within(dialog).getByRole("button", { name: "Decline" }));

    const outcome = await screen.findByText("Your bank declined this request.");
    expect(outcome).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The dialog and its button are gone: focus goes to what happened.
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());
    const sent = calls.filter((call) => call.key === "POST /api/inbox/fr-2612-0017/decline");
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toEqual({ reason: "Outside our sector limits" });
    expect(new Headers(sent[0]?.init?.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
  });

  it("does not take focus when a request that was already declined is opened", async () => {
    stubNode({ ...base(), [PATH]: json(200, { ...ALL_CLEAR, request: { ...REQUEST, status: "declined" } }) });
    renderConsole("/inbox/fr-2612-0017");

    const outcome = await screen.findByText("Your bank declined this request.");
    expect(outcome.parentElement).not.toHaveFocus();
    expect(screen.queryByRole("button", { name: "Decline this request" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
  });

  it("gives focus back to the button when the officer goes back from declining", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...base(), [PATH]: json(200, ALL_CLEAR) });
    renderConsole("/inbox/fr-2612-0017");
    const button = await screen.findByRole("button", { name: "Decline this request" });
    await user.click(button);
    await user.click(await screen.findByRole("button", { name: "Go back" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
  });

  it("approves from the page, then shows the loan's progress and moves focus to the outcome", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base(),
      [PATH]: json(200, ALL_CLEAR),
      "POST /api/inbox/fr-2612-0017/approve": json(200, {
        sagaId: "saga-1",
        enforceableAfter: "2027-02-11T00:00:00.000Z",
        claimExpiresAt: "2027-03-11T00:00:00.000Z",
      }),
      "GET /api/sagas/saga-1": json(200, SAGA),
    });
    renderConsole("/inbox/fr-2612-0017");
    await user.type(await screen.findByLabelText("Amount"), "35000");
    await user.type(screen.getByLabelText("Tenor in days"), "60");
    await user.type(screen.getByLabelText("Client reference"), "CSE-2026-014");
    await user.click(screen.getByRole("button", { name: "Approve the loan" }));
    await user.click(await screen.findByRole("button", { name: "Approve and start" }));

    const outcome = await screen.findByText(/^Approved\. Your node set the claim’s expiry to 11 Mar 2027/);
    expect(outcome).toHaveTextContent("and the enforcement date to 11 Feb 2027.");
    expect(await screen.findByRole("list", { name: "Steps of this loan" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline this request" })).toBeNull();
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());
    expect(calls.filter((call) => call.key.startsWith("POST"))).toHaveLength(1);
  });

  it("shows the loan's progress for a request that was approved, and no form", async () => {
    stubNode({
      ...base(),
      [PATH]: json(200, { ...ALL_CLEAR, request: { ...REQUEST, status: "in_progress", sagaId: "saga-1" } }),
      "GET /api/sagas/saga-1": json(200, {
        ...SAGA,
        step: 9,
        claimTxHash: HASH("1"),
        pledge: { status: "submitted", txHash: HASH("2"), confirmations: { have: 1, need: 3 } },
      }),
    });
    renderConsole("/inbox/fr-2612-0017");

    const steps = await screen.findByRole("list", { name: "Steps of this loan" });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(7);
    expect(within(steps).getByText("1 of 3 confirmations")).toBeVisible();
    // The pledge transaction's own steps sit under their own heading, apart from the loan's.
    expect(screen.getByRole("heading", { name: "The pledge transaction on Cardano" })).toBeVisible();
    const claim = within(steps).getByRole("link", { name: /Midnight transaction 11111111…111111/ });
    expect(claim).toHaveAttribute("href", `https://preview.midnightexplorer.com/transactions/${HASH("1")}`);
    expect(claim).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(steps).getByRole("link", { name: /Cardano transaction 22222222…222222/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${HASH("2")}`,
    );
    expect(screen.queryByRole("heading", { name: "Approve the loan" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decline this request" })).toBeNull();
  });

  it("links a finished loan to its page in the portfolio, and an unfinished one to nothing", async () => {
    // A node may name the loan before the saga is over. There is no loan to open until it is.
    let saga: object = { ...SAGA, step: 9, loanId: "ln-2612-0017" };
    stubNode({
      ...base(),
      [PATH]: json(200, { ...ALL_CLEAR, request: { ...REQUEST, status: "financed", sagaId: "saga-1" } }),
      "GET /api/sagas/saga-1": () => json(200, saga),
    });
    const first = renderConsole("/inbox/fr-2612-0017");
    await screen.findByRole("list", { name: "Steps of this loan" });
    expect(screen.queryByRole("link", { name: "Open the loan in the portfolio" })).toBeNull();
    first.unmount();

    saga = { ...SAGA, state: "completed", step: 11, loanId: "ln-2612-0017", claimTxHash: HASH("1") };
    renderConsole("/inbox/fr-2612-0017");
    expect(await screen.findByRole("link", { name: "Open the loan in the portfolio" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
  });

  it("says a node restart was survived, and that an undone loan released its claim", async () => {
    stubNode({
      ...base(),
      [PATH]: json(200, { ...ALL_CLEAR, request: { ...REQUEST, status: "stopped", sagaId: "saga-1" } }),
      "GET /api/sagas/saga-1": json(200, {
        ...SAGA,
        state: "compensated",
        step: 10,
        recovered: true,
        claimTxHash: HASH("1"),
        pledge: { status: "expired", txHash: HASH("2") },
        releaseTxHash: HASH("3"),
      }),
    });
    renderConsole("/inbox/fr-2612-0017");

    expect(
      await screen.findByText("The pledge did not happen. Claim released so the shipment is not blocked."),
    ).toBeVisible();
    expect(screen.getByText(/Your node restarted during this loan/)).toBeVisible();
    expect(screen.getByText("This loan was not made, and your node undid its claim.")).toBeVisible();
    expect(screen.getByRole("link", { name: /Midnight transaction 33333333…333333/ })).toBeVisible();
  });

  it("says when the bank has no such request, and does not offer to try again", async () => {
    stubNode({ ...base(), "GET /api/inbox/fr-0000/due-diligence": problem(404) });
    renderConsole("/inbox/fr-0000");
    expect(
      await screen.findByRole("heading", { name: "Your bank has no request with this ID" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to the inbox" })).toHaveAttribute("href", "/inbox");
  });

  it("never asks the node for an ID that could leave the API", async () => {
    const { calls } = stubNode(base());
    renderConsole("/inbox/..%2F..%2Fv1%2Ftitles");
    expect(await screen.findByRole("heading", { name: "The request could not be loaded" })).toBeVisible();
    expect(calls.map((call) => call.url)).toEqual(["/api/config", "/api/me"]);
  });
});
