import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ExporterDashboard } from "@/app/(portal)/exporter/dashboard";
import { TitleList } from "@/components/title-list";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { NEW_HOLDER_KEY, OTHER_TITLE_ID, TITLE_ID, titleSummary, TX_HASH, urlOf } from "./title-fixtures";

const items = (rows: unknown[]) => json(200, { items: rows });

const CHECK = {
  id: "chk-1",
  titleId: TITLE_ID,
  blNumber: "SOLU2612040017",
  status: "completed",
  outcome: "pass",
  createdAt: "2026-12-04T10:00:00.000Z",
};
const REQUEST = {
  id: "fr-1",
  titleId: TITLE_ID,
  blNumber: "SOLU2612040017",
  bank: { id: "bank-a", name: "Bank A", city: "Colombo" },
  instrument: "title",
  status: "pledged",
  createdAt: "2026-12-04T11:00:00.000Z",
};
const LISTING = {
  id: "ls-1",
  titleId: OTHER_TITLE_ID,
  blNumber: "SOLU2611300042",
  settlement: "bank_confirmed",
  status: "open",
  buyer: { name: "Hanse Tea Import", keyHash: NEW_HOLDER_KEY },
  expiresAt: "2026-12-14T09:00:00.000Z",
};
const EVENTS = [
  {
    id: "ev-3",
    type: "title.pledged",
    at: "2026-12-04T12:00:00.000Z",
    titleId: TITLE_ID,
    blNumber: "SOLU2612040017",
    txHash: TX_HASH,
  },
  {
    id: "ev-2",
    type: "check.completed",
    at: "2026-12-04T10:00:00.000Z",
    titleId: TITLE_ID,
    blNumber: "SOLU2612040017",
  },
  { id: "ev-1", type: "something.new", at: "2026-12-04T09:30:00.000Z" },
];

type Routes = Parameters<typeof stubApi>[0];

const FULL: Routes = {
  "GET /v1/titles": json(200, {
    items: [
      titleSummary({ status: "pledged", pledged: true }),
      titleSummary({ id: OTHER_TITLE_ID, blNumber: "SOLU2611300042", status: "listed", listed: true }),
    ],
    nextCursor: null,
  }),
  "GET /v1/checks": items([CHECK]),
  "GET /v1/financing-requests": items([REQUEST]),
  "GET /v1/listings": items([LISTING]),
  "GET /v1/events": items(EVENTS),
};

const EMPTY: Routes = {
  "GET /v1/titles": json(200, { items: [], nextCursor: null }),
  "GET /v1/checks": items([]),
  "GET /v1/financing-requests": items([]),
  "GET /v1/listings": items([]),
  "GET /v1/events": items([]),
};

const panel = (name: string) => within(screen.getByRole("region", { name }));

describe("the exporter's dashboard", () => {
  it("shows titles, checks, financing requests, sales and recent activity", async () => {
    const { fetchStub } = stubApi(FULL);
    const { container } = renderApp(<ExporterDashboard />);

    const titles = panel("Titles");
    const bill = await titles.findByRole("link", { name: "Bill SOLU2612040017" });
    expect(bill).toHaveAttribute("href", `/exporter/titles/${TITLE_ID}`);
    expect(titles.getByText("Pledged")).toBeVisible();
    expect(titles.getByText("Listed")).toBeVisible();
    expect(titles.getByText("Public on Cardano")).toBeVisible();

    const checks = panel("Checks");
    expect(await checks.findByText("Passed")).toBeVisible();
    expect(checks.getByText("Off-chain")).toBeVisible();

    const financing = panel("Financing requests");
    expect(await financing.findByText("Bank A (Colombo)")).toBeVisible();
    expect(financing.getByText("Financed: title pledged")).toBeVisible();
    expect(financing.getByText("Off-chain")).toBeVisible();
    // The bank is named only here, never beside the public status.
    expect(titles.queryByText(/Bank/)).toBeNull();

    const sales = panel("Sales");
    expect(await sales.findByText("Open")).toBeVisible();
    expect(sales.getByText(/Mode A: the buyer’s bank releases the title/)).toBeVisible();
    expect(sales.getByText(/Buyer: Hanse Tea Import/)).toBeVisible();
    expect(sales.getByRole("link", { name: "Bill SOLU2611300042" })).toHaveAttribute(
      "href",
      `/exporter/titles/${OTHER_TITLE_ID}`,
    );

    const activity = panel("Recent activity");
    const pledged = await activity.findByRole("link", {
      name: "Title for bill SOLU2612040017 pledged to a lender",
    });
    expect(pledged).toHaveAttribute("href", `/exporter/titles/${TITLE_ID}`);
    const rows = activity.getAllByRole("listitem");
    // An event type the app does not know is left out.
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("Public on Cardano")).toBeVisible();
    expect(within(rows[0]!).getByRole("link", { name: /View transaction/ })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${TX_HASH}`,
    );
    expect(within(rows[1]!).getByText("Document check completed for bill SOLU2612040017")).toBeVisible();
    expect(within(rows[1]!).getByText("Off-chain")).toBeVisible();
    expect(within(rows[1]!).queryByRole("link", { name: /View transaction/ })).toBeNull();

    // The newest events are asked for, not the whole feed.
    const asked = fetchStub.mock.calls.map((call) => urlOf(call));
    expect(asked).toContain("/mock-api/v1/events?order=desc&limit=10");
    expect(asked).toContain("/mock-api/v1/listings?seller=me");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("says what each panel is waiting for while it loads", () => {
    stubApi(FULL);
    renderApp(<ExporterDashboard />);
    for (const noun of ["titles", "checks", "financing requests", "sales", "recent activity"])
      expect(screen.getByText(`Loading your ${noun}`)).toBeInTheDocument();
  });

  it("gives each panel its own empty state", async () => {
    stubApi(EMPTY);
    renderApp(<ExporterDashboard />);

    expect(
      await panel("Titles").findByText(
        "No titles yet: a title appears here when a carrier issues one to your organisation.",
      ),
    ).toBeVisible();
    expect(await panel("Checks").findByText("No checks yet: upload documents on a title.")).toBeVisible();
    expect(
      await panel("Financing requests").findByText(
        "No financing requests yet: ask a member bank from a title.",
      ),
    ).toBeVisible();
    expect(
      await panel("Sales").findByText("No sales yet: list a title to offer it to a buyer."),
    ).toBeVisible();
    expect(await panel("Recent activity").findByText(/Nothing has happened yet/)).toBeVisible();
  });

  it("treats a feed of only unknown events as empty", async () => {
    stubApi({ ...FULL, "GET /v1/events": items([EVENTS[2]]) });
    renderApp(<ExporterDashboard />);
    expect(await panel("Recent activity").findByText(/Nothing has happened yet/)).toBeVisible();
  });

  it("reads the platform's event feed, which has no bill number", async () => {
    stubApi({
      ...FULL,
      "GET /v1/events": json(200, {
        data: [
          {
            cursor: "cursor-1",
            type: "title.pledged",
            occurredAt: "2026-12-04T12:00:00.000Z",
            titleId: TITLE_ID,
            data: { txHash: TX_HASH, status: "pledged" },
          },
        ],
        nextCursor: "cursor-1",
      }),
    });
    renderApp(<ExporterDashboard />);
    const activity = panel("Recent activity");
    expect(await activity.findByRole("link", { name: "A title was pledged to a lender" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}`,
    );
    expect(activity.getByRole("link", { name: /View transaction/ })).toBeVisible();
  });

  it.each([
    ["Titles", "GET /v1/titles", "titles", json(200, { items: [titleSummary()], nextCursor: null })],
    ["Checks", "GET /v1/checks", "checks", items([CHECK])],
    ["Financing requests", "GET /v1/financing-requests", "financing requests", items([REQUEST])],
    ["Sales", "GET /v1/listings", "sales", items([LISTING])],
    ["Recent activity", "GET /v1/events", "recent activity", items(EVENTS)],
  ] as const)(
    "shows a failure in the %s panel only, with a retry that loads it",
    async (name, route, noun, good) => {
      const user = userEvent.setup();
      let healthy = false;
      stubApi({
        ...FULL,
        [route]: () => (healthy ? good : problem(503, "service-unavailable", { requestId: "req-77" })),
      });
      renderApp(<ExporterDashboard />);

      const failed = panel(name);
      const alert = await failed.findByRole("alert");
      expect(alert).toHaveTextContent(`Your ${noun} could not be loaded.`);
      expect(alert).toHaveTextContent("req-77");
      // The other panels are not affected.
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      const other = name === "Checks" ? "Sales" : "Checks";
      await waitFor(() => expect(panel(other).queryByRole("status")).toBeNull());
      expect(panel(other).queryByRole("alert")).toBeNull();

      healthy = true;
      await user.click(failed.getByRole("button", { name: `Try again: ${noun}` }));
      await waitFor(() => expect(failed.queryByRole("alert")).toBeNull());
      expect(failed.getAllByRole("listitem").length).toBeGreaterThan(0);
    },
  );

  it("shows five titles and points to the full list", async () => {
    const many = Array.from({ length: 7 }, (_, index) =>
      titleSummary({
        id: `71${"00".repeat(30)}${(index + 16).toString(16)}`,
        blNumber: `SOLU00000000${index}`,
      }),
    );
    stubApi({ ...FULL, "GET /v1/titles": json(200, { items: many, nextCursor: "8" }) });
    renderApp(<ExporterDashboard />);

    const titles = panel("Titles");
    await titles.findByRole("link", { name: "Bill SOLU000000000" });
    expect(titles.getAllByRole("listitem")).toHaveLength(5);
    expect(titles.getByRole("link", { name: "All titles" })).toHaveAttribute("href", "/exporter/titles");
  });

  it.each([
    [{ status: "queued" }, "Running"],
    [{ status: "extracting" }, "Running"],
    [{ status: "completed", outcome: "fail" }, "Failed"],
    [{ status: "completed", outcome: "needs_review" }, "Needs review"],
    [{ status: "failed" }, "Could not be run"],
  ])("words a check %o", async (overrides, word) => {
    stubApi({ ...FULL, "GET /v1/checks": items([{ ...CHECK, outcome: undefined, ...overrides }]) });
    renderApp(<ExporterDashboard />);
    expect(await panel("Checks").findByText(word)).toBeVisible();
  });

  it("marks a listing that waits for the lender as an off-chain draft", async () => {
    stubApi({
      ...FULL,
      "GET /v1/listings": items([
        { ...LISTING, status: "awaiting_lender", pledged: true, buyer: { keyHash: NEW_HOLDER_KEY } },
      ]),
    });
    renderApp(<ExporterDashboard />);
    const sales = panel("Sales");
    expect(await sales.findByText("Waiting for the lender")).toBeVisible();
    expect(sales.getByText(/A draft, off-chain\./)).toBeVisible();
    expect(sales.queryByText(/On Cardano\./)).toBeNull();
  });
});

describe("the exporter's title list", () => {
  it("links each title to the exporter's own page for it, and keeps its filters in the portal", async () => {
    stubApi({ "GET /v1/titles": json(200, { items: [titleSummary()], nextCursor: null }) });
    renderApp(<TitleList portal="exporter" status={undefined} />);

    const table = await screen.findByRole("table", { name: "Titles" });
    expect(within(table).getByRole("link", { name: /^Title 71000000…000001/ })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}`,
    );
    const filters = within(screen.getByRole("navigation", { name: "Filter by status" }));
    expect(filters.getByRole("link", { name: "All" })).toHaveAttribute("href", "/exporter/titles");
    expect(filters.getByRole("link", { name: "Pledged" })).toHaveAttribute(
      "href",
      "/exporter/titles?status=pledged",
    );
    // An exporter does not issue titles.
    expect(screen.queryByRole("link", { name: "Issue a title" })).toBeNull();
  });

  it("explains an empty list without offering to issue a title", async () => {
    stubApi({ "GET /v1/titles": json(200, { items: [], nextCursor: null }) });
    renderApp(<TitleList portal="exporter" status={undefined} />);

    expect(await screen.findByRole("heading", { name: "No titles yet" })).toBeVisible();
    expect(screen.getByText(/A title appears here when a carrier issues one/)).toBeVisible();
    expect(screen.queryByRole("link", { name: "Issue a title" })).toBeNull();
  });
});
