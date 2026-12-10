import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ALERT_KINDS } from "../src/api/loans";
import { ALERT_WORDS } from "../src/financing/words";

import { ALERT, BANK_A, json, problem, renderConsole, seriousViolations, SESSION, stubNode } from "./helpers";

const base = { "GET /api/config": json(200, BANK_A), "GET /api/me": json(200, SESSION) };
const RUN = "2026-12-09T08:30:00.000Z";

describe("the alerts", () => {
  it("says what each difference means, links to the loan and the claims, and puts open ones first", async () => {
    const acknowledged = {
      ...ALERT,
      id: "al-2612-0002",
      kind: "claim_without_loan",
      raisedAt: "2026-12-08T08:30:00.000Z",
      loanId: null,
      acknowledgedAt: "2026-12-08T09:00:00.000Z",
    };
    stubNode({ ...base, "GET /api/alerts": json(200, { items: [acknowledged, ALERT], lastRunAt: RUN }) });
    renderConsole("/alerts");

    const [open, done] = within(await screen.findByRole("list", { name: "Alerts" })).getAllByRole("listitem");
    expect(within(open!).getByRole("heading", { name: "A claim is near its one-year limit" })).toBeVisible();
    expect(open).toHaveTextContent("Needs attention");
    expect(open).toHaveTextContent("Found 4 Dec 2026, 08:30 UTC.");
    expect(within(open!).getByRole("link", { name: "Open the loan" })).toHaveAttribute(
      "href",
      "/portfolio/ln-2612-0017",
    );
    expect(within(open!).getByRole("link", { name: "Open the claims" })).toHaveAttribute("href", "/claims");
    expect(within(open!).getByRole("button", { name: "Acknowledge" })).toBeVisible();

    expect(within(done!).getByRole("heading", { name: "A claim has no open loan" })).toBeVisible();
    expect(done).toHaveTextContent("Acknowledged 8 Dec 2026, 09:00 UTC.");
    expect(within(done!).queryByRole("button")).toBeNull();
    expect(within(done!).queryByRole("link", { name: "Open the loan" })).toBeNull();

    expect(screen.getByText("Last comparison: 9 Dec 2026, 08:30 UTC.")).toBeVisible();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("has words for every kind of difference the node looks for", () => {
    for (const kind of ALERT_KINDS) {
      expect(ALERT_WORDS[kind].title.length).toBeGreaterThan(10);
      expect(ALERT_WORDS[kind].meaning.length).toBeGreaterThan(40);
    }
  });

  it("acknowledges an alert once, with the CSRF token", async () => {
    const user = userEvent.setup();
    let acknowledgedAt: string | null = null;
    const { calls } = stubNode({
      ...base,
      "GET /api/alerts": () => json(200, { items: [{ ...ALERT, acknowledgedAt }], lastRunAt: RUN }),
      "POST /api/alerts/al-2612-0001/ack": () => {
        acknowledgedAt = "2026-12-09T09:00:00.000Z";
        return json(204, undefined);
      },
    });
    renderConsole("/alerts");
    await user.click(await screen.findByRole("button", { name: "Acknowledge" }));

    expect(await screen.findByText("Acknowledged")).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull());
    const sent = calls.filter((call) => call.key.startsWith("POST"));
    expect(sent).toHaveLength(1);
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
  });

  it("says when acknowledging failed, and leaves the alert open", async () => {
    const user = userEvent.setup();
    stubNode({
      ...base,
      "GET /api/alerts": json(200, { items: [ALERT], lastRunAt: RUN }),
      "POST /api/alerts/al-2612-0001/ack": problem(500),
    });
    renderConsole("/alerts");
    await user.click(await screen.findByRole("button", { name: "Acknowledge" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The alert was not acknowledged.");
    expect(screen.getByRole("button", { name: "Acknowledge" })).toBeVisible();
  });

  it("says when nothing differs, before the first comparison, and when the list could not be loaded", async () => {
    stubNode({ ...base, "GET /api/alerts": json(200, { items: [], lastRunAt: RUN }) });
    const first = renderConsole("/alerts");
    expect(await screen.findByRole("heading", { name: "No differences found" })).toBeVisible();
    expect(screen.getByText(/Last comparison: 9 Dec 2026, 08:30 UTC\./)).toBeVisible();
    first.unmount();

    stubNode({ ...base, "GET /api/alerts": json(200, { items: [], lastRunAt: null }) });
    const second = renderConsole("/alerts");
    expect(await screen.findByText(/Your node has not made its first comparison yet\./)).toBeVisible();
    second.unmount();

    stubNode({ ...base, "GET /api/alerts": problem(500) });
    renderConsole("/alerts");
    expect(await screen.findByRole("heading", { name: "The alerts could not be loaded" })).toBeVisible();
  });
});
