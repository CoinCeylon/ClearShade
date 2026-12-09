import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import {
  BANK_A,
  BANK_B,
  BANK_C,
  json,
  problem,
  renderConsole,
  seriousViolations,
  SESSION,
  stubNode,
  whereAmI,
} from "./helpers";

const signedIn = (config = BANK_A) => ({
  "GET /api/config": json(200, config),
  "GET /api/me": json(200, SESSION),
  "GET /api/inbox": json(200, { items: [], feedReachable: true }),
  "GET /api/portfolio": json(200, { items: [] }),
  "GET /api/claims": json(200, { items: [] }),
  "GET /api/alerts": json(200, { items: [], lastRunAt: null }),
});

const menu = () =>
  within(screen.getByRole("navigation"))
    .getAllByRole("link")
    .map((link) => link.textContent);

describe("the shell", () => {
  it("shows the bank's name, look and menu from the node's configuration", async () => {
    stubNode(signedIn());
    renderConsole("/inbox");

    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Bank A (Colombo), home" })).toHaveAttribute("href", "/inbox");
    expect(document.documentElement.dataset.theme).toBe("bank-a");
    expect(screen.getByRole("navigation", { name: "Bank A (Colombo) menu" })).toBeVisible();
    expect(menu()).toEqual([
      "Inbox",
      "Check a shipment",
      "Portfolio",
      "Listings",
      "Mode A releases",
      "Claims",
      "Alerts",
    ]);
    expect(screen.getByRole("link", { name: "Inbox" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Claims" })).not.toHaveAttribute("aria-current");
    expect(screen.getByText("Nimali Perera")).toBeVisible();
    expect(document.title).toBe("Inbox · Bank A (Colombo)");
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it.each([
    [BANK_B, "bank-b", "Bank B (Colombo)", 7],
    [BANK_C, "bank-c", "Bank C (Hamburg)", 1],
  ] as const)("looks different for each bank: %#", async (config, theme, name, pages) => {
    stubNode(signedIn(config));
    renderConsole("/");

    expect(await screen.findByRole("link", { name: `${name}, home` })).toBeVisible();
    expect(document.documentElement.dataset.theme).toBe(theme);
    expect(menu()).toHaveLength(pages);
  });

  it("opens an importer's bank on its only page", async () => {
    stubNode(signedIn(BANK_C));
    renderConsole("/");

    expect(await screen.findByRole("heading", { name: "Mode A releases" })).toBeVisible();
    expect(whereAmI()).toBe("/releases");
    expect(menu()).toEqual(["Mode A releases"]);
  });

  it("says on every page that the console is private to the bank and where it was served from", async () => {
    stubNode(signedIn());
    renderConsole("/listings");

    await screen.findByRole("heading", { name: "Listings" });
    expect(screen.getByText("Private to your bank")).toBeVisible();
    expect(screen.getByText("This console talks only to your bank’s own node.")).toBeVisible();
    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent(`Served by your bank node at ${window.location.origin}`);
    expect(footer).toHaveTextContent("Test networks only: Cardano Preprod, Midnight Preview.");
  });

  it("walks the menu: each page names itself, and a page still to be built says what it will hold", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode(signedIn());
    renderConsole("/inbox");
    await screen.findByRole("heading", { name: "Inbox" });

    for (const [label, path, built] of [
      ["Check a shipment", "/check", true],
      ["Portfolio", "/portfolio", true],
      ["Listings", "/listings", false],
      ["Mode A releases", "/releases", false],
      ["Claims", "/claims", true],
      ["Alerts", "/alerts", true],
    ] as const) {
      await user.click(screen.getByRole("link", { name: label }));
      expect(await screen.findByRole("heading", { name: label, level: built ? 1 : 2 })).toBeVisible();
      expect(whereAmI()).toBe(path);
      expect(screen.getByRole("link", { name: label })).toHaveAttribute("aria-current", "page");
      expect(document.title).toBe(`${label} · Bank A (Colombo)`);
      expect(screen.queryByText(/This screen is built in issue #46/) === null).toBe(built);
    }
    // Each built page reads its own list; the shipment check and the pages still to be built ask the
    // node nothing. All of it under /api/.
    expect(calls.map((call) => call.url)).toEqual([
      "/api/config",
      "/api/me",
      "/api/inbox",
      "/api/portfolio",
      "/api/claims",
      "/api/alerts",
    ]);
  });

  it("can be walked with the keyboard, starting at the skip link", async () => {
    const user = userEvent.setup();
    stubNode(signedIn());
    renderConsole("/inbox");
    await screen.findByRole("heading", { name: "Inbox" });

    await user.tab();
    expect(screen.getByRole("link", { name: "Skip to main content" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("link", { name: "Bank A (Colombo), home" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Sign out" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("link", { name: "Inbox" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("link", { name: "Check a shipment" })).toHaveFocus();
    await user.tab();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { name: "Portfolio" })).toBeVisible();
  });

  it("sends an officer who is not signed in to sign-in, and remembers the page", async () => {
    stubNode({ "GET /api/config": json(200, BANK_A), "GET /api/me": problem(401) });
    renderConsole("/claims?tab=expiring");

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(whereAmI()).toBe(`/sign-in?next=${encodeURIComponent("/claims?tab=expiring")}`);
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("signs out with the CSRF token, then shows sign-in", async () => {
    const user = userEvent.setup();
    let signedOut = false;
    const { calls } = stubNode({
      "GET /api/config": json(200, BANK_A),
      "GET /api/me": () => (signedOut ? problem(401) : json(200, SESSION)),
      "POST /api/auth/sign-out": () => {
        signedOut = true;
        return new Response(null, { status: 204 });
      },
    });
    renderConsole("/portfolio");

    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeVisible();
    expect(screen.queryByText("Nimali Perera")).toBeNull();
    const sent = calls.find((call) => call.key === "POST /api/auth/sign-out");
    expect(new Headers(sent?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
  });

  it("forgets the officer even when the node does not answer the sign-out", async () => {
    const user = userEvent.setup();
    stubNode({ ...signedIn(), "POST /api/auth/sign-out": problem(503) });
    renderConsole("/portfolio");

    await user.click(await screen.findByRole("button", { name: "Sign out" }));

    await waitFor(() => expect(whereAmI()).toMatch(/^\/sign-in/));
    expect(screen.queryByText("Nimali Perera")).toBeNull();
  });

  it("shows a loading state while the session is checked", async () => {
    let answer: (response: Response) => void = () => {};
    stubNode({
      "GET /api/config": json(200, BANK_A),
      "GET /api/me": () => new Promise<Response>((resolve) => (answer = resolve)),
    });
    renderConsole("/inbox");

    expect(await screen.findByText("Checking your session")).toBeVisible();
    expect(screen.queryByRole("navigation")).toBeNull();

    answer(json(200, SESSION));
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
  });

  it("says so when the session cannot be checked, and tries again on request", async () => {
    const user = userEvent.setup();
    let broken = true;
    stubNode({
      "GET /api/config": json(200, BANK_A),
      "GET /api/me": () => (broken ? problem(500) : json(200, SESSION)),
    });
    renderConsole("/inbox");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your session could not be checked");
    expect(alert).toHaveTextContent("Your bank node could not do that.");

    broken = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
  });

  it("returns to a deep link after a reload", async () => {
    stubNode(signedIn());
    renderConsole("/alerts");
    expect(await screen.findByRole("heading", { name: "Alerts" })).toBeVisible();
    expect(whereAmI()).toBe("/alerts");
  });

  it("says when an address has no page", async () => {
    stubNode(signedIn());
    renderConsole("/nothing-here");

    expect(await screen.findByRole("heading", { name: "There is no page at this address" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to Inbox" })).toHaveAttribute("href", "/inbox");
    // The menu stays, so the officer is not stranded.
    expect(menu()).toHaveLength(7);
  });

  it("says when a page belongs to another kind of bank", async () => {
    stubNode(signedIn(BANK_C));
    renderConsole("/claims");

    expect(await screen.findByRole("heading", { name: "Your bank does not have this page" })).toBeVisible();
    expect(screen.getByText(/a role that Bank C \(Hamburg\) does not have/)).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to Mode A releases" })).toHaveAttribute("href", "/releases");
  });
});

describe("starting the console", () => {
  it("draws nothing of the bank until the node has said which bank it is", async () => {
    let answer: (response: Response) => void = () => {};
    stubNode({
      "GET /api/config": () => new Promise<Response>((resolve) => (answer = resolve)),
      "GET /api/me": json(200, SESSION),
    });
    renderConsole("/inbox");

    expect(await screen.findByText("Starting the console")).toBeVisible();
    expect(document.documentElement.dataset.theme).toBeUndefined();

    answer(json(200, BANK_B));
    expect(await screen.findByRole("link", { name: "Bank B (Colombo), home" })).toBeVisible();
  });

  it("says the node is not responding, and starts when it answers", async () => {
    const user = userEvent.setup();
    let down = true;
    stubNode({
      "GET /api/config": () => (down ? Promise.reject(new TypeError("Failed to fetch")) : json(200, BANK_A)),
      "GET /api/me": json(200, SESSION),
    });
    renderConsole("/inbox");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The console could not start");
    expect(alert).toHaveTextContent("Your bank node is not responding.");

    down = false;
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
  });

  it.each([
    ["a colour in place of a theme", { theme: "#c2341c" }],
    ["an unknown theme", { theme: "bank-z" }],
    [
      "an explorer link that is not https",
      { explorers: { cardanoTx: "http://x.example/{hash}", midnightTx: "x" } },
    ],
  ])("does not start on a configuration with %s", async (_, change) => {
    const { calls } = stubNode({
      "GET /api/config": json(200, { ...BANK_A, ...change }),
      "GET /api/me": json(200, SESSION),
    });
    renderConsole("/inbox");

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The console could not start");
    expect(alert).toHaveTextContent("described itself in a way this console does not accept");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    // Nothing else was asked of the node, and the session was never read.
    expect(calls.map((call) => call.key)).toEqual(["GET /api/config"]);
  });
});
