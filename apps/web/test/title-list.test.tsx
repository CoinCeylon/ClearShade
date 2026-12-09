import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { TitleList } from "@/app/(portal)/carrier/titles/title-list";
import { isTitleFilter } from "@/lib/api/titles";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { OTHER_TITLE_ID, TITLE_ID, titleSummary, urlOf } from "./title-fixtures";

const page = (items: unknown[], nextCursor: string | null = null) => json(200, { items, nextCursor });

describe("the carrier's title list", () => {
  it("shows each title with its bill, holder, status and explorer link", async () => {
    stubApi({
      "GET /v1/titles": page([
        titleSummary(),
        titleSummary({ id: OTHER_TITLE_ID, blNumber: "SOLU2611300042", status: "listed", pledged: true }),
      ]),
    });
    const { container } = renderApp(<TitleList status={undefined} />);

    const table = await screen.findByRole("table", { name: "Titles" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);

    const first = within(rows[0]!);
    expect(first.getByRole("link", { name: /^Title 71000000…000001/ })).toHaveAttribute(
      "href",
      `/carrier/titles/${TITLE_ID}`,
    );
    expect(first.getByText("SOLU2612040017")).toBeVisible();
    expect(first.getByText("Ceylon Leaf Exports")).toBeVisible();
    expect(first.getByText("Active")).toBeVisible();
    const explorer = first.getByRole("link", { name: /Explorer/ });
    expect(explorer).toHaveAttribute("href", expect.stringContaining("ab0000"));
    expect(explorer).toHaveAttribute("rel", "noopener noreferrer");

    // A listed title that is also pledged says both.
    const second = within(rows[1]!);
    expect(second.getByText("Listed")).toBeVisible();
    expect(second.getByText("Pledged")).toBeVisible();

    // Where the data lives is said on the page.
    expect(screen.getByText("Public on Cardano")).toBeVisible();
    expect(screen.getByText("Off-chain")).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it.each([
    [undefined, "/mock-api/v1/titles"],
    ["pledged", "/mock-api/v1/titles?status=pledged"],
    ["surrender_requested", "/mock-api/v1/titles?status=surrender_requested"],
    ["retired", "/mock-api/v1/titles?status=retired"],
  ] as const)("asks the API for the %s filter", async (status, expected) => {
    const { fetchStub } = stubApi({ "GET /v1/titles": page([titleSummary()]) });
    renderApp(<TitleList status={status} />);
    await screen.findByRole("table");
    expect(urlOf(fetchStub.mock.calls[0]!)).toBe(expected);
  });

  it("marks the chosen filter and links each one to its address", async () => {
    stubApi({ "GET /v1/titles": page([titleSummary({ status: "pledged", pledged: true })]) });
    renderApp(<TitleList status="pledged" />);

    const filters = within(screen.getByRole("navigation", { name: "Filter by status" }));
    expect(filters.getAllByRole("link").map((link) => link.textContent)).toEqual([
      "All",
      "Active",
      "Pledged",
      "Listed",
      "Surrender requested",
      "Retired",
    ]);
    expect(filters.getByRole("link", { name: "Pledged" })).toHaveAttribute("aria-current", "page");
    expect(filters.getByRole("link", { name: "All" })).toHaveAttribute("href", "/carrier/titles");
    expect(filters.getByRole("link", { name: "Retired" })).toHaveAttribute(
      "href",
      "/carrier/titles?status=retired",
    );
    await screen.findByRole("table");
  });

  it("accepts only known filters from the address", () => {
    expect(isTitleFilter("pledged")).toBe(true);
    expect(isTitleFilter("issuing")).toBe(false);
    expect(isTitleFilter("anything")).toBe(false);
    expect(isTitleFilter(["pledged"])).toBe(false);
    expect(isTitleFilter(undefined)).toBe(false);
  });

  it("loads the next page with the cursor the API gave", async () => {
    const user = userEvent.setup();
    let calls = 0;
    const { fetchStub } = stubApi({
      "GET /v1/titles": () =>
        calls++ === 0
          ? page([titleSummary()], "8")
          : page([titleSummary({ id: OTHER_TITLE_ID, blNumber: "SOLU2611100002" })]),
    });
    renderApp(<TitleList status="active" />);

    await user.click(await screen.findByRole("button", { name: "Load more" }));
    expect(await screen.findByText("SOLU2611100002")).toBeVisible();
    expect(urlOf(fetchStub.mock.calls[1]!)).toBe("/mock-api/v1/titles?status=active&cursor=8");
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(screen.getByText("Showing 2 titles.")).toBeVisible();
  });

  it("says what is loading before the answer arrives", () => {
    stubApi({ "GET /v1/titles": () => new Response(new ReadableStream()) });
    renderApp(<TitleList status={undefined} />);
    expect(screen.getByText("Loading your titles")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("explains how to get a first title when there are none", async () => {
    stubApi({ "GET /v1/titles": page([]) });
    renderApp(<TitleList status={undefined} />);
    expect(await screen.findByRole("heading", { name: "No titles yet" })).toBeVisible();
    expect(
      screen.getByText("No titles yet. Issue one here, or send one through the API with your API key."),
    ).toBeVisible();
  });

  it("says a filter has no titles without suggesting none exist", async () => {
    stubApi({ "GET /v1/titles": page([]) });
    renderApp(<TitleList status="retired" />);
    expect(await screen.findByRole("heading", { name: "No titles with the status “Retired”" })).toBeVisible();
  });

  it("shows an error with a retry when the API is down, and recovers", async () => {
    const user = userEvent.setup();
    let down = true;
    stubApi({
      "GET /v1/titles": () => (down ? problem(503, "dependency-unavailable") : page([titleSummary()])),
    });
    renderApp(<TitleList status={undefined} />);

    expect(await screen.findByRole("heading", { name: "Your titles could not be loaded" })).toBeVisible();
    expect(screen.queryByText(/503|dependency-unavailable/)).toBeNull();

    down = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByRole("table")).toBeVisible());
  });

  it("offers no retry when the role is not allowed", async () => {
    stubApi({ "GET /v1/titles": problem(403, "forbidden") });
    renderApp(<TitleList status={undefined} />);
    expect(await screen.findByText("Your role does not allow this action.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});
