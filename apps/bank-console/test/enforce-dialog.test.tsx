import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import type { Loan } from "../src/api/loans";
import { enforceGate } from "../src/financing/enforce";

import {
  BANK_A,
  HASH,
  json,
  keyOf,
  LOAN,
  problem,
  renderConsole,
  seriousViolations,
  SESSION,
  stubNode,
  writes,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };
const PAGE = "/portfolio/ln-2612-0017";
const GET = "GET /api/loans/ln-2612-0017";
const POST = "POST /api/loans/ln-2612-0017/enforce";

// LOAN can be enforced after 11 Feb 2027, 00:00 UTC.
const BEFORE = "2027-02-10T23:59:59.000Z";
const AT = "2027-02-11T00:00:00.000Z";
const detail = (change: object = {}, loan: object = {}) => ({
  loan: { ...LOAN, ...loan },
  sagaId: null,
  timeline: [],
  chainTime: AT,
  enforcement: null,
  ...change,
});
const section = () => screen.findByRole("region", { name: "If the loan is not repaid" });

describe("enforceGate", () => {
  const loan = LOAN as Loan;

  it("allows it from the moment Cardano's time reaches the date, and not a second before", () => {
    expect(enforceGate(loan, AT)).toEqual({ offered: true, allowed: true });
    expect(enforceGate(loan, "2027-03-01T00:00:00.000Z")).toEqual({ offered: true, allowed: true });
    expect(enforceGate(loan, BEFORE)).toEqual({
      offered: true,
      allowed: false,
      reason: "Cardano does not allow it before 11 Feb 2027, 00:00 UTC",
    });
  });

  it("does not allow it while the node has not read Cardano's time", () => {
    for (const chainTime of [null, undefined, ""])
      expect(enforceGate(loan, chainTime)).toEqual({
        offered: true,
        allowed: false,
        reason: "Your node has not read the time on Cardano yet",
      });
  });

  it("offers it for a title that is listed as well as one that is only pledged", () => {
    expect(enforceGate({ ...loan, state: "listed", titleState: "listed" }, AT)).toEqual({
      offered: true,
      allowed: true,
    });
  });

  // One reason at a time: every other field still reads like a pledge that could be enforced.
  it.each([
    ["a claim-only loan", { collateral: "claim_only" }],
    ["a pledge without a date", { enforceableAfter: null }],
    ["a repaid loan", { state: "repaid" }],
    ["an enforced loan", { state: "enforced" }],
    ["a title that is no longer pledged", { titleState: "active" }],
    ["a loan without a title", { titleId: null, titleState: null }],
  ] as const)("does not offer it for %s", (_, change) => {
    expect(enforceGate({ ...loan, ...change }, "2999-01-01T00:00:00.000Z")).toEqual({ offered: false });
  });
});

describe("enforcing a pledge", () => {
  it("is off before the date on Cardano, and says from when", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...base, [GET]: json(200, detail({ chainTime: BEFORE })) });
    renderConsole(PAGE);

    const card = await section();
    expect(card).toHaveTextContent(
      "From 11 Feb 2027, 00:00 UTC, your bank alone can take the title: enforcing moves it to a key your bank controls.",
    );
    const button = within(card).getByRole("button", { name: "Enforce the pledge" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Cardano does not allow it before 11 Feb 2027, 00:00 UTC");
    await user.click(button);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes(calls)).toHaveLength(0);
    // The claim of a loan that runs is not there to be released.
    expect(screen.getByRole("region", { name: "Claim in the financing registry" })).not.toHaveTextContent(
      "Release it on the Claims page",
    );
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("goes by the time on Cardano, not by the clock of the officer's computer", async () => {
    // A date long past for any browser, and a chain that has not reached it: still off.
    stubNode({
      ...base,
      [GET]: json(
        200,
        detail({ chainTime: "2019-12-31T00:00:00.000Z" }, { enforceableAfter: "2020-01-01T00:00:00.000Z" }),
      ),
    });
    const first = renderConsole(PAGE);
    expect(within(await section()).getByRole("button", { name: "Enforce the pledge" })).toBeDisabled();
    first.unmount();

    // A date far ahead for any browser, and a chain that has passed it: on.
    stubNode({
      ...base,
      [GET]: json(
        200,
        detail({ chainTime: "2999-01-02T00:00:00.000Z" }, { enforceableAfter: "2999-01-01T00:00:00.000Z" }),
      ),
    });
    const second = renderConsole(PAGE);
    expect(within(await section()).getByRole("button", { name: "Enforce the pledge" })).toBeEnabled();
    second.unmount();

    // A node that does not say what time Cardano has: off.
    stubNode({ ...base, [GET]: json(200, { loan: LOAN, sagaId: null, timeline: [] }) });
    renderConsole(PAGE);
    const button = within(await section()).getByRole("button", { name: "Enforce the pledge" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Your node has not read the time on Cardano yet");
  });

  it("enforces only after the question and the tick, once, and then shows both transactions", async () => {
    const user = userEvent.setup();
    let enforcement: object | null = null;
    const { calls } = stubNode({
      ...base,
      [GET]: () => json(200, detail({ enforcement }, { state: "listed", titleState: "listed" })),
      [POST]: () => {
        const cancelTx = { status: "submitted", txHash: HASH("6"), confirmations: { have: 1, need: 3 } };
        // By the time the loan is read again, another block has confirmed it.
        enforcement = { cancelTx: { ...cancelTx, confirmations: { have: 2, need: 3 } }, enforceTx: null };
        return json(200, { cancelTx, enforceTx: null });
      },
    });
    renderConsole(PAGE);
    const card = await section();
    const button = within(card).getByRole("button", { name: "Enforce the pledge" });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAccessibleDescription();
    await user.click(button);

    const dialog = await screen.findByRole("alertdialog", { name: "Enforce this pledge?" });
    expect(dialog).toHaveTextContent(
      "Enforcing moves title aaaaaaaa…aaaaaa to a key your bank controls. Any open listing is cancelled first. This is final on Cardano.",
    );
    const tick = within(dialog).getByRole("checkbox", {
      name: "The loan to Ceylon Spice Exports (Pvt) Ltd is in default, and my bank has decided to take the title",
    });
    const confirm = within(dialog).getByRole("button", { name: "Enforce the pledge" });
    expect(tick).not.toBeChecked();
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(writes(calls)).toHaveLength(0);
    expect(await seriousViolations(document.body)).toEqual([]);

    // Ticking and going back sends nothing, returns focus, and the tick is not kept.
    await user.click(tick);
    expect(confirm).toBeEnabled();
    await user.click(within(dialog).getByRole("button", { name: "Go back" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
    expect(writes(calls)).toHaveLength(0);

    await user.click(button);
    const again = await screen.findByRole("alertdialog");
    expect(within(again).getByRole("checkbox")).not.toBeChecked();
    expect(within(again).getByRole("button", { name: "Enforce the pledge" })).toBeDisabled();
    await user.click(within(again).getByRole("checkbox"));
    await user.click(within(again).getByRole("button", { name: "Enforce the pledge" }));

    // The listing goes first; Enforce waits for it.
    expect(
      await within(card).findByRole("heading", { name: "First, the open listing is cancelled" }),
    ).toBeVisible();
    // What the node says about the loan now counts for more than what it answered a moment ago.
    await waitFor(() =>
      expect(card).toHaveTextContent(
        "Cancel the listing of title aaaaaaaa…aaaaaa: sent to Cardano. 2 of 3 blocks have confirmed it.",
      ),
    );
    expect(card).toHaveTextContent("Waiting for the listing to be cancelled.");
    expect(within(card).queryByRole("button", { name: "Enforce the pledge" })).toBeNull();
    // The button has gone, so focus is on what replaced it.
    await waitFor(() =>
      expect(
        within(card).getByRole("heading", { name: "First, the open listing is cancelled" }).closest("div"),
      ).toHaveFocus(),
    );

    const sent = writes(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.key).toBe(POST);
    expect(sent[0]?.init?.body).toBeUndefined();
    expect(keyOf(sent[0])).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
  });

  it("shows what the node answered until the loan itself says so", async () => {
    const user = userEvent.setup();
    stubNode({
      ...base,
      // A node whose answer about the loan lags behind.
      [GET]: json(200, detail()),
      [POST]: json(200, {
        cancelTx: null,
        enforceTx: { status: "signed", txHash: HASH("7") },
      }),
    });
    renderConsole(PAGE);
    const card = await section();
    await user.click(within(card).getByRole("button", { name: "Enforce the pledge" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("checkbox"));
    await user.click(within(dialog).getByRole("button", { name: "Enforce the pledge" }));

    expect(
      await within(card).findByRole("heading", { name: "The title moves to a key your bank controls" }),
    ).toBeVisible();
    expect(card).toHaveTextContent(
      "Enforce the pledge of title aaaaaaaa…aaaaaa: the transaction is signed and is being sent to Cardano.",
    );
    // Nothing is left to press a second time.
    expect(within(card).queryByRole("button", { name: "Enforce the pledge" })).toBeNull();
  });

  it("shows an enforcement the node reports, without a listing to cancel", async () => {
    stubNode({
      ...base,
      [GET]: json(
        200,
        detail({
          enforcement: {
            cancelTx: null,
            enforceTx: { status: "submitted", txHash: HASH("7"), confirmations: { have: 2, need: 3 } },
          },
        }),
      ),
    });
    renderConsole(PAGE);
    const card = await section();
    expect(card).toHaveTextContent(
      "Enforce the pledge of title aaaaaaaa…aaaaaa: sent to Cardano. 2 of 3 blocks have confirmed it.",
    );
    expect(within(card).queryByRole("heading", { name: "First, the open listing is cancelled" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "Enforce the pledge" })).toBeNull();
    // Opening the page moves focus nowhere.
    expect(card).not.toContainElement(document.activeElement as HTMLElement);
    expect(card).not.toHaveTextContent("Your bank holds the title.");
  });

  it("says, once the title is the bank's, that the claim stays until an officer releases it", async () => {
    stubNode({
      ...base,
      [GET]: json(
        200,
        detail(
          {
            timeline: [
              { kind: "enforced", at: "2027-02-12T08:30:00.000Z", tx: { chain: "cardano", hash: HASH("7") } },
            ],
            enforcement: {
              cancelTx: null,
              enforceTx: { status: "confirmed", txHash: HASH("7"), confirmations: { have: 3, need: 3 } },
            },
          },
          { state: "enforced", titleState: "active" },
        ),
      ),
    });
    renderConsole(PAGE);
    const card = await section();
    expect(card).toHaveTextContent(
      "Your bank holds the title. The claim on Midnight stays live until an officer releases it on the Claims page, once the goods are realised.",
    );
    const state = screen.getByRole("region", { name: "Loan" });
    expect(state).toHaveTextContent("Enforced");
    expect(within(state).getByRole("link", { name: /Cardano transaction 77777777…777777/ })).toBeVisible();
    expect(screen.getByRole("region", { name: "Claim in the financing registry" })).toHaveTextContent(
      "Release it on the Claims page once the goods are realised.",
    );
    expect(screen.getByRole("list", { name: "Events of this loan" })).toHaveTextContent(
      "Pledge enforced: the title moved to a key your bank controls",
    );
  });

  it("says when the node refused, and the pledge is not shown as enforced", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base,
      [GET]: json(200, detail()),
      [POST]: problem(409, "The pledge cannot be enforced before the date agreed for it"),
    });
    renderConsole(PAGE);
    const card = await section();
    const enforce = async () => {
      await user.click(within(card).getByRole("button", { name: "Enforce the pledge" }));
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("checkbox"));
      await user.click(within(dialog).getByRole("button", { name: "Enforce the pledge" }));
    };
    await enforce();
    expect(await within(card).findByRole("alert")).toHaveTextContent("The pledge was not enforced.");
    expect(
      within(card).queryByRole("heading", { name: "The title moves to a key your bank controls" }),
    ).toBeNull();

    // The same action again carries the same key.
    await enforce();
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(keyOf(writes(calls)[0])).toBe(keyOf(writes(calls)[1]));
  });

  it.each([
    ["a claim-only loan", { collateral: "claim_only", enforceableAfter: null, titleState: "active" }],
    ["a repaid loan", { state: "repaid", titleState: "active", claimState: "released" }],
  ])("is not on the page of %s", async (_, loan) => {
    stubNode({ ...base, [GET]: json(200, detail({ chainTime: "2999-01-01T00:00:00.000Z" }, loan)) });
    renderConsole(PAGE);
    await screen.findByRole("heading", { name: "Loan to Ceylon Spice Exports (Pvt) Ltd" });
    expect(screen.queryByRole("region", { name: "If the loan is not repaid" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enforce the pledge" })).toBeNull();
  });
});
