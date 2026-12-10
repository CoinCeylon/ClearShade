import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { readRenewal, renewalRange } from "../src/routes/claims";

import {
  BANK_A,
  bodyOf,
  CLAIM,
  HASH,
  json,
  problem,
  renderConsole,
  seriousViolations,
  SESSION,
  stubNode,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };
const HELD = { ...CLAIM, pledgeHeld: true };
const keyOf = (call: { init: RequestInit | undefined } | undefined) =>
  new Headers(call?.init?.headers).get("idempotency-key");

describe("renewalRange and readRenewal", () => {
  const claim = { expiresAt: "2027-03-11T00:00:00.000Z", lifetimeCapAt: "2027-12-09T08:30:00.000Z" };

  it("allows the day after the present expiry up to the day of the one-year limit", () => {
    expect(renewalRange(claim)).toEqual({ first: "2027-03-12", last: "2027-12-09" });
  });

  it("has no day left for a claim that ends on the day of its limit", () => {
    expect(
      renewalRange({ expiresAt: "2027-12-09T00:00:00.000Z", lifetimeCapAt: "2027-12-09T08:30:00.000Z" }),
    ).toBeNull();
    expect(
      renewalRange({ expiresAt: "2027-12-08T00:00:00.000Z", lifetimeCapAt: "2027-12-09T08:30:00.000Z" }),
    ).toEqual({
      first: "2027-12-09",
      last: "2027-12-09",
    });
  });

  it.each([
    ["", "Enter the new expiry date"],
    ["2027-02-30x", "Enter the new expiry date"],
    ["2027-03-11", "Choose a date after the present expiry, 11 Mar 2027"],
    ["2027-12-10", "Choose 9 Dec 2027 or earlier: a claim lives one year at most"],
  ])("refuses %s", (value, error) => {
    expect(readRenewal(value, claim)).toEqual({ error });
  });

  it("sends the chosen day as the start of that day in UTC", () => {
    expect(readRenewal("2027-03-12", claim)).toEqual({ expiresAt: "2027-03-12T00:00:00.000Z" });
    expect(readRenewal("2027-12-09", claim)).toEqual({ expiresAt: "2027-12-09T00:00:00.000Z" });
  });
});

describe("the claims", () => {
  it("lists each claim with its expiry, its one-year limit and whether the pledge is still held", async () => {
    const released = {
      ...CLAIM,
      id: "cl-2611-0042",
      state: "released",
      lastRenewedAt: "2026-12-01T08:30:00.000Z",
    };
    // Sent out of order: the screen puts live claims first.
    stubNode({ ...base, "GET /api/claims": json(200, { items: [released, HELD] }) });
    renderConsole("/claims");

    const table = await screen.findByRole("table", { name: "Claims" });
    const [, held, done] = within(table).getAllByRole("row");
    expect(within(held!).getByRole("link", { name: "Ceylon Spice Exports (Pvt) Ltd" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
    expect(held).toHaveTextContent("Live");
    expect(held).toHaveTextContent("11 Mar 2027");
    expect(held).toHaveTextContent("9 Dec 2027");
    expect(held).toHaveTextContent("Still held");
    expect(held).toHaveTextContent("Never");
    expect(done).toHaveTextContent("Released");
    expect(done).toHaveTextContent("1 Dec 2026");
    expect(done).toHaveTextContent("Nothing to do");
    expect(within(done!).queryByRole("button")).toBeNull();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("does not offer release while the pledge on Cardano is live, and says why", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...base, "GET /api/claims": json(200, { items: [HELD] }) });
    renderConsole("/claims");

    const release = await screen.findByRole("button", { name: /^Release/ });
    expect(release).toBeDisabled();
    expect(release).toHaveAccessibleDescription("Your pledge on Cardano is still active");
    expect(screen.getByText("Your pledge on Cardano is still active")).toBeVisible();
    await user.click(release);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
    // Renewal stays open: a live pledge needs its claim kept alive.
    expect(screen.getByRole("button", { name: /^Renew/ })).toBeEnabled();
  });

  it("releases a claim only after the question, once, and moves focus to what happened", async () => {
    const user = userEvent.setup();
    let state = "live";
    const { calls } = stubNode({
      ...base,
      "GET /api/claims": () => json(200, { items: [{ ...CLAIM, state }] }),
      "POST /api/claims/cl-2612-0017/release": () => {
        state = "released";
        return json(200, { txHash: HASH("7") });
      },
    });
    renderConsole("/claims");
    const release = await screen.findByRole("button", { name: /^Release/ });
    expect(release).toBeEnabled();
    expect(screen.queryByText("Your pledge on Cardano is still active")).toBeNull();

    await user.click(release);
    const dialog = await screen.findByRole("alertdialog", { name: "Release this claim?" });
    expect(dialog).toHaveTextContent("Any member bank can then lend on this shipment.");
    expect(dialog).toHaveTextContent("Ceylon Spice Exports (Pvt) Ltd");
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
    // Going back sends nothing and returns focus to the button.
    await user.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
    await waitFor(() => expect(release).toHaveFocus());

    await user.click(release);
    await user.click(await screen.findByRole("button", { name: "Release the claim" }));
    const outcome = (
      await screen.findByText(
        "Claim for Ceylon Spice Exports (Pvt) Ltd released. Any member bank can now lend on this shipment.",
      )
    ).closest<HTMLElement>("[role=status]")!;
    expect(
      within(outcome).getByRole("link", { name: /Midnight transaction 77777777…777777/ }),
    ).toHaveAttribute("href", `https://preview.midnightexplorer.com/transactions/${HASH("7")}`);
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Release/ })).toBeNull());

    const sent = calls.filter((call) => call.key.startsWith("POST"));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.init?.body).toBeUndefined();
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
  });

  it("says when the node refused the release, and keeps the key for the retry", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base,
      "GET /api/claims": json(200, { items: [CLAIM] }),
      "POST /api/claims/cl-2612-0017/release": problem(409, "Your pledge on Cardano is still active"),
    });
    renderConsole("/claims");
    await user.click(await screen.findByRole("button", { name: /^Release/ }));
    await user.click(await screen.findByRole("button", { name: "Release the claim" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The claim was not released.");
    expect(screen.queryByText(/Claim for .* released/)).toBeNull();

    await user.click(screen.getByRole("button", { name: /^Release/ }));
    await user.click(await screen.findByRole("button", { name: "Release the claim" }));
    await waitFor(() => expect(calls.filter((call) => call.key.startsWith("POST"))).toHaveLength(2));
    const [first, second] = calls.filter((call) => call.key.startsWith("POST"));
    expect(keyOf(first)).toBe(keyOf(second));
  });

  it("renews a claim to a day within its one-year limit, and shows the expiry the node set", async () => {
    const user = userEvent.setup();
    let expiresAt = CLAIM.expiresAt;
    const { calls } = stubNode({
      ...base,
      "GET /api/claims": () => json(200, { items: [{ ...CLAIM, expiresAt }] }),
      "POST /api/claims/cl-2612-0017/renew": () => {
        expiresAt = "2027-04-15T00:00:00.000Z";
        return json(200, { txHash: HASH("8"), expiresAt });
      },
    });
    renderConsole("/claims");
    const renew = await screen.findByRole("button", { name: /^Renew/ });
    await user.click(renew);

    const dialog = await screen.findByRole("dialog", { name: "Renew this claim" });
    expect(dialog).toHaveTextContent("expires on 11 Mar 2027");
    expect(dialog).toHaveTextContent("until 9 Dec 2027 at most");
    const field = within(dialog).getByLabelText("New expiry date");
    // Four weeks after the present expiry is offered first.
    expect(field).toHaveValue("2027-04-08");
    expect(field).toHaveAttribute("min", "2027-03-12");
    expect(field).toHaveAttribute("max", "2027-12-09");

    await user.clear(field);
    await user.click(within(dialog).getByRole("button", { name: "Renew the claim" }));
    expect(within(dialog).getByText("Enter the new expiry date")).toBeVisible();
    await user.type(field, "2027-12-25");
    await user.click(within(dialog).getByRole("button", { name: "Renew the claim" }));
    expect(within(dialog).getByText(/Choose 9 Dec 2027 or earlier/)).toBeVisible();
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);

    await user.clear(field);
    await user.type(field, "2027-04-10");
    await user.click(within(dialog).getByRole("button", { name: "Renew the claim" }));

    // The node rounded the day up to a whole week; the page shows the node's date, not the one typed.
    const outcome = (
      await screen.findByText("Claim for Ceylon Spice Exports (Pvt) Ltd renewed until 15 Apr 2027.")
    ).closest<HTMLElement>("[role=status]")!;
    expect(within(outcome).getByRole("link", { name: /Midnight transaction 88888888…888888/ })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(outcome.parentElement).toHaveFocus());

    const sent = calls.filter((call) => call.key.startsWith("POST"));
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toEqual({ expiresAt: "2027-04-10T00:00:00.000Z" });
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("offers no renewal for a claim at its one-year limit", async () => {
    stubNode({
      ...base,
      "GET /api/claims": json(200, {
        items: [{ ...CLAIM, expiresAt: "2027-12-09T00:00:00.000Z" }],
      }),
    });
    renderConsole("/claims");

    expect(await screen.findByText("At its one-year limit: it cannot be renewed.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Renew/ })).toBeNull();
    expect(screen.getByRole("button", { name: /^Release/ })).toBeEnabled();
  });

  it("says when there are no claims, and when the list could not be loaded", async () => {
    stubNode({ ...base, "GET /api/claims": json(200, { items: [] }) });
    const first = renderConsole("/claims");
    expect(await screen.findByRole("heading", { name: "No claims yet" })).toBeVisible();
    first.unmount();

    stubNode({ ...base, "GET /api/claims": problem(500) });
    renderConsole("/claims");
    expect(await screen.findByRole("heading", { name: "The claims could not be loaded" })).toBeVisible();
  });
});
