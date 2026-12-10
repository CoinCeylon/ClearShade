import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { AuditScreen, filterOf } from "@/app/(portal)/admin/audit-log/audit-screen";
import { auditQuery } from "@/lib/api/admin";

import { AUDIT, auditEntry } from "./admin-fixtures";
import { json, problem, renderApp, seriousViolations, statusText, stubApi } from "./helpers";

/* The admin's Audit log page: read-only, filtered by the platform, paged by cursor. */

type Query = Record<string, string>;
/** Answers the log, and keeps the query of each request. */
function log(answer: (query: Query) => Response) {
  const queries: Query[] = [];
  const stub = stubApi({
    [AUDIT]: ({ query }) => {
      const asked = Object.fromEntries(query);
      queries.push(asked);
      return answer(asked);
    },
  });
  return { ...stub, queries, ...renderApp(<AuditScreen />) };
}
const page = (items: unknown[], nextCursor: string | null = null) => json(200, { items, nextCursor });
const rows = async () => {
  const table = await screen.findByRole("table", { name: "Audit log" });
  return within(table).getAllByRole("row").slice(1);
};

describe("auditQuery", () => {
  it("sends only the parts of the filter that are set", () => {
    expect(auditQuery({}).toString()).toBe("");
    expect(Object.fromEntries(auditQuery({ actor: " Nimal ", action: "title." }))).toEqual({
      actor: "Nimal",
      action: "title.",
    });
    expect(Object.fromEntries(auditQuery({ organisation: "   " }))).toEqual({});
  });

  it("turns each day into the whole of that day in UTC", () => {
    expect(Object.fromEntries(auditQuery({ from: "2026-12-01", to: "2026-12-09" }))).toEqual({
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-09T23:59:59.999Z",
    });
  });

  it("drops a day that is not a day", () => {
    expect(Object.fromEntries(auditQuery({ from: "yesterday", to: "2026-12-09T10:00" }))).toEqual({});
  });

  it("adds the cursor of the page before", () => {
    expect(Object.fromEntries(auditQuery({ action: "auth" }, "audit-9"))).toEqual({
      action: "auth",
      cursor: "audit-9",
    });
  });
});

describe("filterOf", () => {
  it("leaves out the empty fields", () => {
    expect(
      filterOf({ actor: "", organisation: " Serendib ", action: "", from: "2026-12-01", to: "" }),
    ).toEqual({
      organisation: "Serendib",
      from: "2026-12-01",
    });
  });
});

describe("the Audit log page", () => {
  it("lists the entries with who, what, to what and when", async () => {
    log(() =>
      page([auditEntry(1), auditEntry(2, { actor: { name: "Booking system" }, action: "api-key.use" })]),
    );
    const [first, second] = await rows();
    const one = within(first!);
    expect(one.getByText("Nimal Perera")).toBeVisible();
    expect(one.getByText("Serendib Ocean Lines")).toBeVisible();
    expect(one.getByText("title.issue")).toBeVisible();
    expect(one.getByText("Bill SOLU2611280001")).toBeVisible();
    expect(one.getByText("10 Dec 2026, 08:59 UTC")).toBeVisible();
    expect(within(second!).getByText("Booking system")).toBeVisible();
    expect(statusText()).toContain("2 entries shown; that is all of them.");
  });

  it("links an entry's transaction to the explorer, and says when it has none", async () => {
    log(() =>
      page([
        auditEntry(1),
        auditEntry(2, { txHash: undefined }),
        auditEntry(3, { txHash: undefined, transactionId: undefined, target: undefined }),
      ]),
    );
    const [onChain, pending, none] = await rows();
    expect(within(onChain!).getByRole("link")).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${"01".repeat(32)}`,
    );
    expect(within(onChain!).getByRole("link")).toHaveAccessibleName(/Transaction of title\.issue/);
    expect(within(pending!).getByText("Not on Cardano yet")).toBeVisible();
    expect(within(pending!).queryByRole("link")).toBeNull();
    expect(within(none!).getAllByText("None")).toHaveLength(2);
  });

  it("names the fields the platform left out, and shows no value for them", async () => {
    log(() =>
      page([
        auditEntry(1, {
          actor: { name: "Unknown" },
          action: "auth.sign-in.refused",
          target: undefined,
          txHash: undefined,
          transactionId: undefined,
          redacted: ["email", "ip"],
        }),
        auditEntry(2),
      ]),
    );
    const [refused, plain] = await rows();
    expect(within(refused!).getByText("Left out")).toBeVisible();
    expect(within(refused!).getByText("email, ip")).toBeVisible();
    expect(within(plain!).queryByText("Left out")).toBeNull();
  });

  it("asks the platform for what the filter says, and shows what comes back", async () => {
    const { queries } = log((query) =>
      page(
        query.actor
          ? [auditEntry(4, { actor: { name: "Ayesha Fernando" } })]
          : [auditEntry(1), auditEntry(2)],
      ),
    );
    expect(await rows()).toHaveLength(2);

    await userEvent.type(screen.getByLabelText("Actor"), "ayesha");
    await userEvent.type(screen.getByLabelText("Organisation"), "Ceylon");
    await userEvent.type(screen.getByLabelText("Action"), "title.");
    fireEvent.change(screen.getByLabelText("From (UTC)"), { target: { value: "2026-12-01" } });
    fireEvent.change(screen.getByLabelText("To (UTC)"), { target: { value: "2026-12-09" } });
    // Typing alone asks for nothing.
    expect(queries).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "Apply filter" }));

    expect(await screen.findByText("Ayesha Fernando")).toBeVisible();
    expect(queries.at(-1)).toEqual({
      actor: "ayesha",
      organisation: "Ceylon",
      action: "title.",
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-09T23:59:59.999Z",
    });
    expect(statusText()).toContain("1 entry shown for this filter; that is all of them.");
  });

  it("does not send a range that ends before it starts", async () => {
    const { queries } = log(() => page([auditEntry(1)]));
    await rows();
    fireEvent.change(screen.getByLabelText("From (UTC)"), { target: { value: "2026-12-09" } });
    fireEvent.change(screen.getByLabelText("To (UTC)"), { target: { value: "2026-12-01" } });
    expect(await screen.findByText("The last day is before the first day.")).toBeVisible();
    expect(screen.getByLabelText("To (UTC)")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Apply filter" })).toBeDisabled();
    // Enter in a field submits the form all the same: still nothing is sent.
    fireEvent.submit(screen.getByRole("form", { name: "Filter the audit log" }));
    expect(queries).toHaveLength(1);

    // The same day twice is a range of one day.
    fireEvent.change(screen.getByLabelText("To (UTC)"), { target: { value: "2026-12-09" } });
    expect(screen.queryByText("The last day is before the first day.")).toBeNull();
    expect(screen.getByRole("button", { name: "Apply filter" })).toBeEnabled();
  });

  it("says when nothing matches the filter, and clears it", async () => {
    const { queries } = log((query) => page(query.action ? [] : [auditEntry(1)]));
    await rows();
    await userEvent.type(screen.getByLabelText("Action"), "nothing");
    await userEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    expect(await screen.findByRole("heading", { name: "No entry matches this filter" })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Clear the filter" }));
    expect(await rows()).toHaveLength(1);
    expect(screen.getByLabelText("Action")).toHaveValue("");
    // The unfiltered log was read once already; clearing asks for nothing it does not have.
    expect(queries.filter((query) => query.action)).toEqual([{ action: "nothing" }]);
  });

  it("says when the log itself is empty", async () => {
    log(() => page([]));
    expect(await screen.findByRole("heading", { name: "The audit log is empty" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear the filter" })).toBeNull();
  });

  it("loads the next page from the cursor, under the same filter", async () => {
    const { queries } = log((query) =>
      query.cursor === "audit-2" ? page([auditEntry(3)]) : page([auditEntry(1), auditEntry(2)], "audit-2"),
    );
    expect(await rows()).toHaveLength(2);
    expect(statusText()).toContain("2 entries shown; there are more.");

    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(async () => expect(await rows()).toHaveLength(3));
    expect(queries.at(-1)).toEqual({ cursor: "audit-2" });
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(statusText()).toContain("3 entries shown; that is all of them.");
  });

  it("keeps what it has when the next page cannot be loaded", async () => {
    log((query) => (query.cursor ? problem(400, "validation-error") : page([auditEntry(1)], "audit-1")));
    await rows();
    await userEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("More entries could not be loaded.");
    expect(await rows()).toHaveLength(1);
  });

  it("says when the log cannot be loaded, and loads it again when asked", async () => {
    let down = true;
    log(() => (down ? problem(503, "unavailable") : page([auditEntry(1)])));
    expect(await screen.findByRole("heading", { name: "The audit log could not be loaded" })).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await rows()).toHaveLength(1);
  });

  it("offers no retry to someone the platform refuses", async () => {
    log(() => problem(403, "forbidden"));
    expect(await screen.findByRole("heading", { name: "The audit log could not be loaded" })).toBeVisible();
    expect(screen.getByText("Your role does not allow this action.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers nothing that changes an entry", async () => {
    log(() => page([auditEntry(1)]));
    const [row] = await rows();
    expect(within(row!).queryByRole("button")).toBeNull();
    expect(within(row!).queryByRole("textbox")).toBeNull();
  });

  it("has no serious accessibility problem", async () => {
    const { container } = log(() => page([auditEntry(1, { redacted: ["ip"] }), auditEntry(2)], "audit-2"));
    await rows();
    expect(await seriousViolations(container)).toEqual([]);
  });
});
