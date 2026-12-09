import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PortalShell } from "@/app/(portal)/portal-shell";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

const router = { replace: vi.fn(), push: vi.fn() };
let pathname = "/exporter";
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => pathname,
}));
// The 3D sea needs WebGL, which jsdom does not have. The shell is what is under test here.
vi.mock("@/components/sea", () => ({
  Sea: () => null,
  PortholeLoading: ({ label }: { label: string }) => <p role="status">{label}</p>,
}));

const session = (role: string, demoMode: boolean) => ({
  user: { id: `demo-${role}`, name: "Ayesha Fernando", email: "ayesha@ceylon-leaf.example" },
  organisation: { id: "org-1", name: "Ceylon Leaf Exports" },
  role,
  csrfToken: "csrf-1",
  demoMode,
});
const DEMO_USERS = [
  { id: "demo-carrier", name: "Nimal Perera", organisation: "Serendib Ocean Lines", role: "carrier" },
  { id: "demo-exporter", name: "Ayesha Fernando", organisation: "Ceylon Leaf Exports", role: "exporter" },
];

beforeEach(() => {
  router.replace.mockClear();
  pathname = "/exporter";
});

function renderShell() {
  return renderApp(
    <PortalShell>
      <h1>Page content</h1>
    </PortalShell>,
  );
}

describe("portal shell", () => {
  it("shows a loading state while the session is being checked", () => {
    stubApi({ "GET /v1/auth/session": json(200, session("exporter", false)) });
    renderShell();
    expect(screen.getByText("Checking your session")).toHaveAttribute("role", "status");
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("sends a visitor with no session to sign-in, remembering the page", async () => {
    pathname = "/exporter/financing";
    stubApi({ "GET /v1/auth/session": problem(401, "unauthenticated") });
    renderShell();
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/sign-in?next=%2Fexporter%2Ffinancing"));
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it.each([
    ["carrier", "/carrier", ["Titles", "Issue title", "Surrender requests", "API keys"]],
    ["exporter", "/exporter", ["Dashboard", "Titles", "Financing", "Sales"]],
    ["importer", "/importer", ["Wallet", "Offers", "My titles"]],
    ["admin", "/admin", ["Members", "Registry", "Health", "Audit log"]],
  ])("a %s sees the page and only its own menu", async (role, home, labels) => {
    pathname = home;
    stubApi({ "GET /v1/auth/session": json(200, session(role, false)) });
    renderShell();

    expect(await screen.findByText("Page content")).toBeVisible();
    const menu = screen.getByRole("navigation");
    expect(
      within(menu)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(labels);
    expect(within(menu).getByRole("link", { name: labels[0] })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("main")).toBeVisible();
    expect(screen.getByRole("link", { name: "Skip to main content" })).toHaveAttribute("href", "#main");
  });

  it("shows the 403 page, not the page, on another role's address", async () => {
    pathname = "/carrier/issue";
    stubApi({ "GET /v1/auth/session": json(200, session("exporter", false)) });
    renderShell();

    expect(await screen.findByRole("heading", { name: "This page is for another role" })).toBeVisible();
    expect(screen.getByText(/Error 403/)).toBeVisible();
    expect(screen.queryByText("Page content")).toBeNull();
    // The menu is still the signed-in role's own.
    expect(within(screen.getByRole("navigation")).getAllByRole("link")[0]).toHaveTextContent("Dashboard");
  });

  it("shows no demo banner, role switcher or reset button outside demo mode", async () => {
    const { calls } = stubApi({ "GET /v1/auth/session": json(200, session("exporter", false)) });
    renderShell();
    await screen.findByText("Page content");

    expect(screen.queryByText(/demo mode/i)).toBeNull();
    expect(screen.queryByLabelText("View as")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset demo" })).toBeNull();
    expect(calls.map((call) => call.key)).not.toContain("GET /v1/auth/demo-users");
  });

  it("shows the banner, role switcher and reset in demo mode", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, session("exporter", true)),
      "GET /v1/auth/demo-users": json(200, DEMO_USERS),
    });
    renderShell();

    expect(await screen.findByText(/test networks only/i)).toBeVisible();
    expect(await screen.findByLabelText("View as")).toHaveValue("demo-exporter");
    expect(screen.getByRole("button", { name: "Reset demo" })).toBeEnabled();
  });

  it("asks before resetting, sends the CSRF token, and hides the button on a server without reset", async () => {
    const { calls } = stubApi({
      "GET /v1/auth/session": json(200, session("exporter", true)),
      "GET /v1/auth/demo-users": json(200, DEMO_USERS),
      "POST /v1/demo/reset": problem(404, "not-found"),
    });
    renderShell();

    await userEvent.click(await screen.findByRole("button", { name: "Reset demo" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Reset the demo data?" });
    expect(calls.some((call) => call.key === "POST /v1/demo/reset")).toBe(false);

    await userEvent.click(within(dialog).getByRole("button", { name: "Reset demo data" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Reset demo" })).toBeNull());
    const reset = calls.find((call) => call.key === "POST /v1/demo/reset");
    expect(new Headers(reset?.init?.headers).get("x-csrf-token")).toBe("csrf-1");
    expect(await screen.findByText("This server cannot reset demo data.")).toBeVisible();
  });

  it("signs out from the account menu with the keyboard and leaves for sign-in", async () => {
    let signedIn = true;
    const { calls } = stubApi({
      "GET /v1/auth/session": () =>
        signedIn ? json(200, session("exporter", false)) : problem(401, "unauthenticated"),
      "POST /v1/auth/sign-out": () => {
        signedIn = false;
        return new Response(null, { status: 204 });
      },
    });
    renderShell();
    const account = await screen.findByRole("button", { name: "Account: Ayesha Fernando" });

    account.focus();
    await userEvent.keyboard("{Enter}");
    const signOut = await screen.findByRole("menuitem", { name: "Sign out" });
    signOut.focus();
    await userEvent.keyboard("{Enter}");

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/sign-in?next=%2Fexporter"));
    expect(calls.some((call) => call.key === "POST /v1/auth/sign-out")).toBe(true);
    expect(screen.queryByText("Page content")).toBeNull();
  });

  it("offers a retry when the session check cannot reach the API", async () => {
    stubApi({});
    renderShell();
    const alert = await screen.findByRole("alert", {}, { timeout: 4000 });
    expect(alert).toHaveTextContent("We could not check your session");
    expect(within(alert).getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("has no serious accessibility problems", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, session("exporter", true)),
      "GET /v1/auth/demo-users": json(200, DEMO_USERS),
    });
    const { container } = renderShell();
    await screen.findByLabelText("View as");
    expect(await seriousViolations(container)).toEqual([]);
  });
});
