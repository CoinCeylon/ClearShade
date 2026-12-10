import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { SurrenderQueue } from "@/app/(portal)/carrier/surrenders/surrender-queue";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { OTHER_TITLE_ID, TITLE_ID, titleSummary, transaction, TX_HASH, urlOf } from "./title-fixtures";

const REQUEST = { id: "sr-1", requestedAt: "2026-12-06T10:16:00.000Z" };
const free = titleSummary({ status: "surrender_requested", surrenderRequest: REQUEST });
const pledged = titleSummary({
  id: OTHER_TITLE_ID,
  blNumber: "SOLU2611270028",
  status: "surrender_requested",
  pledged: true,
  surrenderRequest: { id: "sr-2", requestedAt: "2026-12-05T15:04:00.000Z" },
});
const page = (items: unknown[]) => json(200, { items, nextCursor: null });
const SURRENDER = `POST /v1/titles/${TITLE_ID}/surrender`;

const rowOf = (bill: string) => within(screen.getByRole("link", { name: `Bill ${bill}` }).closest("tr")!);

describe("the surrender queue", () => {
  it("asks for the titles whose surrender was requested", async () => {
    const { fetchStub } = stubApi({ "GET /v1/titles": page([free]) });
    const { container } = renderApp(<SurrenderQueue />);

    const row = within((await screen.findByRole("link", { name: "Bill SOLU2612040017" })).closest("tr")!);
    expect(urlOf(fetchStub.mock.calls[0]!)).toBe("/mock-api/v1/titles?status=surrender_requested");
    expect(row.getByText("Ceylon Leaf Exports")).toBeVisible();
    expect(row.getByText("6 Dec 2026, 10:16 UTC")).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it.each([
    ["pledged", { pledged: true }, "Pledged"],
    ["listed", { listed: true }, "Listed"],
  ])("disables approval for a %s title and says why", async (_state, flags, badge) => {
    const { calls } = stubApi({ "GET /v1/titles": page([{ ...pledged, pledged: false, ...flags }]) });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    const row = rowOf("SOLU2611270028");
    const button = row.getByRole("button", { name: "Approve and co-sign" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Only an active, unpledged title can be surrendered.");
    expect(row.getByText(badge)).toBeVisible();

    await userEvent.setup().click(button);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
  });

  it("asks before burning the title, and does nothing on Cancel", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({ "GET /v1/titles": page([free, pledged]) });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    await user.click(
      rowOf("SOLU2612040017").getByRole("button", {
        name: "Approve and co-sign the surrender of bill SOLU2612040017",
      }),
    );
    const dialog = await screen.findByRole("alertdialog", { name: "Approve this surrender?" });
    expect(dialog).toHaveTextContent("This burns the title token. It cannot be undone.");
    // The safe choice has the focus.
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
  });

  it("backs out with Escape", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({ "GET /v1/titles": page([free]) });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: /^Approve and co-sign/ }));
    await screen.findByRole("alertdialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
  });

  it("approves with the request's ID and an idempotency key, then follows the transaction", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({
      "GET /v1/titles": page([free, pledged]),
      [SURRENDER]: json(202, { transactionId: "tx-9", txHash: TX_HASH }),
      "GET /v1/transactions/tx-9": json(200, transaction("confirmed", { id: "tx-9", purpose: "surrender" })),
    });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: /surrender of bill SOLU2612040017/ }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Approve and co-sign" }));

    const done = within(
      (await screen.findByRole("heading", { name: "Approved just now" })).closest("section")!,
    );
    expect(done.getByText(/Bill SOLU2612040017/)).toBeVisible();
    expect(await done.findByText("Surrender: confirmed on Cardano.")).toBeVisible();

    const sent = calls.find((call) => call.key === SURRENDER)!;
    expect(JSON.parse(sent.init!.body as string)).toEqual({ approve: true, requestId: "sr-1" });
    expect(new Headers(sent.init!.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);

    // The approved title has left the queue; the other request is still waiting.
    expect(screen.queryByRole("button", { name: /surrender of bill SOLU2612040017/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Bill SOLU2611270028" })).toBeVisible();
  });

  it("keeps one key across a retry after a failure", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls } = stubApi({
      "GET /v1/titles": page([free]),
      [SURRENDER]: () =>
        attempts++ === 0
          ? problem(503, "sponsor-pool-exhausted")
          : json(202, { transactionId: "tx-9", txHash: TX_HASH }),
      "GET /v1/transactions/tx-9": json(200, transaction("built", { id: "tx-9" })),
    });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    const approve = async () => {
      await user.click(screen.getByRole("button", { name: /surrender of bill/ }));
      await user.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Approve and co-sign" }),
      );
    };

    await approve();
    expect(await screen.findByText(/The platform is busy sending other transactions/)).toBeVisible();
    await approve();
    await screen.findByRole("heading", { name: "Approved just now" });

    const keys = calls
      .filter((call) => call.key === SURRENDER)
      .map((call) => new Headers(call.init!.headers).get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("shows the API's reason when a title can no longer be surrendered", async () => {
    const user = userEvent.setup();
    stubApi({
      "GET /v1/titles": page([free]),
      [SURRENDER]: problem(409, "conflict", {
        detail: "Only an active, unpledged title can be surrendered.",
      }),
    });
    renderApp(<SurrenderQueue />);
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: /surrender of bill/ }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Approve and co-sign" }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Not approved.");
    expect(alert).toHaveTextContent("Only an active, unpledged title can be surrendered.");
  });

  it("says so when nothing is waiting", async () => {
    stubApi({ "GET /v1/titles": page([]) });
    renderApp(<SurrenderQueue />);
    expect(await screen.findByRole("heading", { name: "No surrender requests" })).toBeVisible();
  });

  it("shows loading, then an error with a retry", async () => {
    const user = userEvent.setup();
    let down = true;
    stubApi({ "GET /v1/titles": () => (down ? problem(503, "internal-error") : page([free])) });
    renderApp(<SurrenderQueue />);

    expect(screen.getByText("Loading surrender requests")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "The surrender requests could not be loaded" }),
    ).toBeVisible();
    down = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table")).toBeVisible();
  });
});
