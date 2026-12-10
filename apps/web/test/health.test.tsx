import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { HEALTH_REFRESH_MS, HealthScreen, summarise } from "@/app/(portal)/admin/health/health-screen";
import { HealthSchema } from "@/lib/api/admin";

import { HEALTH, health, LAST_TX, SPONSOR_ADDRESS } from "./admin-fixtures";
import { json, problem, renderApp, seriousViolations, statusText, stubApi } from "./helpers";

/* The admin's Health page: the platform's own report of what it depends on. */

const show = (answer: Response | (() => Response)) => {
  const stub = stubApi({ [HEALTH]: answer });
  return { ...stub, ...renderApp(<HealthScreen />) };
};
const card = async (title: string) =>
  within((await screen.findByRole("heading", { name: title })).closest("li")!);
const dependency = (name: string, state: string, detail?: string) => ({
  name,
  state,
  ...(detail ? { detail } : {}),
});

describe("summarise", () => {
  const of = (...states: string[]) =>
    summarise(
      HealthSchema.parse(health({ dependencies: states.map((s, i) => dependency(`Part ${i + 1}`, s)) }))
        .dependencies,
    );

  it("says all is well only when every dependency is", () => {
    expect(of("ok", "ok", "ok")).toEqual({ ok: true, text: "All 3 dependencies are answering." });
    expect(of("ok")).toEqual({ ok: true, text: "The one dependency is answering." });
  });

  it("names each dependency that is not well, and how", () => {
    expect(of("ok", "degraded", "down")).toEqual({
      ok: false,
      text: "2 of 3 need attention: Part 2 is degraded, Part 3 is down.",
    });
  });

  it("does not call an empty report healthy", () => {
    expect(of()).toEqual({ ok: false, text: "The platform reported on no dependency." });
  });
});

describe("the Health page", () => {
  it("shows each dependency with its state in words", async () => {
    show(json(200, health()));
    for (const name of ["Database", "Blockfrost", "Proof server", "Midnight indexer"])
      expect((await card(name)).getByText("OK")).toBeVisible();
    expect((await card("Blockfrost")).getByText("Answered in 212 ms")).toBeVisible();
    expect(statusText()).toMatch(/^All 4 dependencies are answering\. Checked at /);
  });

  it("marks a dependency that is down, and says so at the top", async () => {
    show(
      json(
        200,
        health({
          dependencies: [
            dependency("Database", "ok"),
            dependency("Proof server", "down", "Connection refused"),
            dependency("Midnight indexer", "degraded", "Answered in 4,812 ms"),
          ],
        }),
      ),
    );
    const proof = await card("Proof server");
    expect(proof.getByText("Down")).toBeVisible();
    expect(proof.getByText("Connection refused")).toBeVisible();
    expect((await card("Midnight indexer")).getByText("Degraded")).toBeVisible();
    expect((await card("Database")).getByText("The platform gave no detail.")).toBeVisible();
    expect(statusText()).toContain(
      "2 of 3 need attention: Proof server is down, Midnight indexer is degraded.",
    );
  });

  it("shows how far the indexer is behind the tip", async () => {
    show(json(200, health()));
    const lag = await card("Indexer lag");
    expect(lag.getByText("blocks behind").parentElement).toHaveTextContent("2 blocks behind");
    expect(lag.getByText("3100118")).toBeVisible();
    expect(lag.getByText("3100120")).toBeVisible();
  });

  it("counts one block as one, and never shows an indexer ahead of the tip", async () => {
    const one = show(json(200, health({ indexer: { lastIndexedBlock: 9, tip: 10 } })));
    expect((await card("Indexer lag")).getByText("block behind").parentElement).toHaveTextContent(
      "1 block behind",
    );
    one.unmount();
    show(json(200, health({ indexer: { lastIndexedBlock: 12, tip: 10 } })));
    expect((await card("Indexer lag")).getByText("blocks behind").parentElement).toHaveTextContent(
      "0 blocks behind",
    );
  });

  it("shows the open jobs, and marks failed ones", async () => {
    const fine = show(json(200, health()));
    const jobs = await card("Open jobs");
    expect(jobs.getByText("3")).toBeVisible();
    expect(jobs.getByText(/None has failed\./)).toBeVisible();
    expect(jobs.queryByText(/failed$/)).toBeNull();
    fine.unmount();

    show(json(200, health({ jobs: { open: 5, failed: 2 } })));
    const failing = await card("Open jobs");
    expect(failing.getByText("2 failed")).toBeVisible();
    expect(failing.queryByText(/None has failed/)).toBeNull();
  });

  it("shows the fee sponsor's balance and address, above the alert level", async () => {
    show(json(200, health()));
    const sponsor = await card("Fee sponsor");
    expect(sponsor.getByText("1,840.50 ADA")).toBeVisible();
    expect(sponsor.getByText("Funded")).toBeVisible();
    expect(sponsor.getByText("Above the alert level of 100.00 ADA.")).toBeVisible();
    expect(sponsor.getByText(SPONSOR_ADDRESS)).toBeVisible();
    expect(sponsor.queryByRole("alert")).toBeNull();
  });

  it("raises the low-balance alert below the level, and not at it", async () => {
    const low = show(
      json(
        200,
        health({
          feeSponsor: { address: SPONSOR_ADDRESS, lovelace: "99999999", lowBelowLovelace: "100000000" },
        }),
      ),
    );
    const sponsor = await card("Fee sponsor");
    expect(sponsor.getByText("Low balance")).toBeVisible();
    expect(sponsor.getByRole("alert")).toHaveTextContent("Below the alert level of 100.00 ADA.");
    expect(sponsor.queryByText("Funded")).toBeNull();
    low.unmount();

    show(
      json(
        200,
        health({
          feeSponsor: { address: SPONSOR_ADDRESS, lovelace: "100000000", lowBelowLovelace: "100000000" },
        }),
      ),
    );
    expect((await card("Fee sponsor")).getByText("Funded")).toBeVisible();
  });

  it("compares balances as whole numbers, however long", async () => {
    // As text, "9" sorts after "10000000000".
    show(
      json(
        200,
        health({ feeSponsor: { address: SPONSOR_ADDRESS, lovelace: "9", lowBelowLovelace: "10000000000" } }),
      ),
    );
    expect((await card("Fee sponsor")).getByText("Low balance")).toBeVisible();
  });

  it("links the last confirmed transaction to the explorer", async () => {
    show(json(200, health()));
    const last = await card("Last confirmed transaction");
    expect(last.getByText("confirm release")).toBeVisible();
    expect(last.getByRole("link", { name: "See it on the explorer" })).toHaveAttribute(
      "href",
      `https://preprod.cardanoscan.io/transaction/${LAST_TX}`,
    );
  });

  it("says what the platform did not report", async () => {
    show(
      json(
        200,
        health({
          indexer: undefined,
          jobs: undefined,
          feeSponsor: undefined,
          lastConfirmedTransaction: undefined,
        }),
      ),
    );
    expect((await card("Indexer lag")).getByText("Not reported.")).toBeVisible();
    expect((await card("Open jobs")).getByText("Not reported.")).toBeVisible();
    expect((await card("Fee sponsor")).getByText("Not reported.")).toBeVisible();
    expect(
      (await card("Last confirmed transaction")).getByText("No transaction has been confirmed yet."),
    ).toBeVisible();
  });

  it("shows no report at all when the platform is down, and asks again when told to", async () => {
    let down = true;
    show(() => (down ? problem(503, "unavailable") : json(200, health())));
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "The platform did not report its health" }),
    ).toBeVisible();
    expect(alert).toHaveTextContent("If the platform itself is down, nothing on this page can be read.");
    expect(screen.queryByRole("heading", { name: "Dependencies" })).toBeNull();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Dependencies" })).toBeVisible();
  });

  it("does not show an old report as current when the next one fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let down = false;
      show(() => (down ? problem(503, "unavailable") : json(200, health())));
      await card("Database");
      down = true;
      await act(() => vi.advanceTimersByTimeAsync(HEALTH_REFRESH_MS + 100));
      expect(
        await screen.findByRole("heading", { name: "The platform did not report its health" }),
      ).toBeVisible();
      expect(screen.queryByRole("heading", { name: "Dependencies" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not show a report it cannot read as one", async () => {
    show(json(200, health({ dependencies: [dependency("Database", "fine")] })));
    expect(
      await screen.findByRole("heading", { name: "The platform did not report its health" }),
    ).toBeVisible();
  });

  it("labels the page off-chain", async () => {
    show(json(200, health()));
    await card("Database");
    expect(screen.getByText("Off-chain")).toBeVisible();
  });

  it("has no serious accessibility problem", async () => {
    const { container } = show(json(200, health({ jobs: { open: 1, failed: 1 } })));
    await card("Database");
    expect(await seriousViolations(container)).toEqual([]);
  });
});
