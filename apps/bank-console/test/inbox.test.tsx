import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import {
  BANK_A,
  HASH,
  json,
  problem,
  renderConsole,
  REQUEST,
  seriousViolations,
  SESSION,
  stubNode,
  whereAmI,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };

const SECOND = {
  ...REQUEST,
  id: "fr-2612-0011",
  exporter: "Lanka Tea Traders (Pvt) Ltd",
  titleId: null,
  kind: "invoice_finance",
  status: "financed",
  sagaId: "saga-9",
};

describe("the inbox", () => {
  it("lists the requests with a link to each, and says where the data comes from", async () => {
    stubNode({ ...base, "GET /api/inbox": json(200, { items: [REQUEST, SECOND], feedReachable: true }) });
    renderConsole("/inbox");

    const table = await screen.findByRole("table", { name: "Financing requests" });
    const [, first, second] = within(table).getAllByRole("row");
    expect(first).toHaveTextContent("9 Dec 2026, 06:30 UTC");
    expect(first).toHaveTextContent("Loan against the title");
    expect(first).toHaveTextContent("Awaiting a decision");
    expect(first).toHaveTextContent(`${HASH("a").slice(0, 8)}…${HASH("a").slice(-6)}`);
    expect(within(first!).getByRole("link", { name: "Ceylon Spice Exports (Pvt) Ltd" })).toHaveAttribute(
      "href",
      "/inbox/fr-2612-0017",
    );
    expect(second).toHaveTextContent("No title");
    expect(second).toHaveTextContent("Invoice finance");
    expect(second).toHaveTextContent("Financed");

    expect(screen.getByText("Shared with your bank by the exporter.")).toBeVisible();
    expect(document.title).toBe("Inbox · Bank A (Colombo)");
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("asks the node for one status when the filter is used, and keeps the choice in the address", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({
      ...base,
      "GET /api/inbox": ({ init }) => {
        void init;
        return json(200, { items: [REQUEST], feedReachable: true });
      },
    });
    renderConsole("/inbox");
    await screen.findByRole("table", { name: "Financing requests" });

    await user.selectOptions(screen.getByLabelText("Show"), "Financed");
    await waitFor(() => expect(calls.at(-1)?.url).toBe("/api/inbox?status=financed"));
    expect(whereAmI()).toBe("/inbox?status=financed");

    await user.selectOptions(screen.getByLabelText("Show"), "All requests");
    await waitFor(() => expect(whereAmI()).toBe("/inbox"));
  });

  it("ignores a status in the address that is not one of the five", async () => {
    const { calls } = stubNode({ ...base, "GET /api/inbox": json(200, { items: [], feedReachable: true }) });
    renderConsole("/inbox?status=../../v1/titles");
    await screen.findByRole("heading", { name: "No financing requests yet" });
    expect(calls.map((call) => call.url)).toContain("/api/inbox");
    expect(calls.every((call) => !call.url.includes("v1"))).toBe(true);
  });

  it("says that requests arrive from the platform event feed when there are none", async () => {
    stubNode({ ...base, "GET /api/inbox": json(200, { items: [], feedReachable: true }) });
    renderConsole("/inbox");
    expect(await screen.findByRole("heading", { name: "No financing requests yet" })).toBeVisible();
    expect(
      screen.getByText(
        "No financing requests for Bank A (Colombo) yet. New requests arrive from the platform event feed.",
      ),
    ).toBeVisible();
  });

  it("says so when no request has the chosen status", async () => {
    stubNode({ ...base, "GET /api/inbox": json(200, { items: [], feedReachable: true }) });
    renderConsole("/inbox?status=declined");
    expect(await screen.findByRole("heading", { name: "No requests with this status" })).toBeVisible();
  });

  it("warns when the node cannot reach the platform, and still shows what it has", async () => {
    stubNode({ ...base, "GET /api/inbox": json(200, { items: [REQUEST], feedReachable: false }) });
    renderConsole("/inbox");
    expect(await screen.findByText(/Your node cannot reach the platform/)).toBeVisible();
    expect(screen.getByRole("table", { name: "Financing requests" })).toBeVisible();
  });

  it("explains a failure and loads again on request", async () => {
    const user = userEvent.setup();
    let broken = true;
    stubNode({
      ...base,
      "GET /api/inbox": () => (broken ? problem(400) : json(200, { items: [REQUEST], feedReachable: true })),
    });
    renderConsole("/inbox");
    expect(await screen.findByRole("heading", { name: "The inbox could not be loaded" })).toBeVisible();

    broken = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table", { name: "Financing requests" })).toBeVisible();
  });

  it("refuses an answer with a request ID that could leave the API", async () => {
    stubNode({
      ...base,
      "GET /api/inbox": json(200, { items: [{ ...REQUEST, id: "../../v1/titles" }], feedReachable: true }),
    });
    renderConsole("/inbox");
    expect(await screen.findByRole("heading", { name: "The inbox could not be loaded" })).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
