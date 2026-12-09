import { screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SignInPanel } from "@/app/sign-in/sign-in-panel";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

const router = { replace: vi.fn(), push: vi.fn() };
let search = "";
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(search),
}));

const DEMO_USERS = [
  { id: "demo-carrier", name: "Nimal Perera", organisation: "Serendib Ocean Lines", role: "carrier" },
  { id: "demo-exporter", name: "Ayesha Fernando", organisation: "Ceylon Leaf Exports", role: "exporter" },
];
const EXPORTER_SESSION = {
  user: { id: "demo-exporter", name: "Ayesha Fernando", email: "ayesha@ceylon-leaf.example" },
  organisation: { id: "org-exporter", name: "Ceylon Leaf Exports" },
  role: "exporter",
  csrfToken: "csrf-1",
  demoMode: true,
};
const signedOut = problem(401, "unauthenticated");

beforeEach(() => {
  router.replace.mockClear();
  search = "";
});

async function fillAndSubmit() {
  await userEvent.type(screen.getByLabelText("Email"), "ayesha@ceylon-leaf.example");
  await userEvent.type(screen.getByLabelText("Password"), "a-long-password");
  await userEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("sign-in", () => {
  it("hides the demo picker when the API is not in demo mode", async () => {
    // With DEMO_MODE=false the API does not have the demo-users route at all.
    const { calls } = stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": problem(404, "not-found"),
    });
    renderApp(<SignInPanel />);

    await waitFor(() => expect(calls.map((call) => call.key)).toContain("GET /v1/auth/demo-users"));
    await waitFor(() => expect(document.querySelector(".skeleton")).toBeNull());
    expect(screen.queryByText(/demo user/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /carrier|exporter|importer|admin/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
  });

  it("shows one button per demo user when the API is in demo mode", async () => {
    stubApi({ "GET /v1/auth/session": signedOut, "GET /v1/auth/demo-users": json(200, DEMO_USERS) });
    renderApp(<SignInPanel />);

    expect(await screen.findByRole("button", { name: /Carrier.*Serendib Ocean Lines/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Exporter.*Ceylon Leaf Exports/ })).toBeEnabled();
  });

  it("signs in a demo user with one click and goes to that role's home", async () => {
    let signedIn = false;
    const { calls } = stubApi({
      "GET /v1/auth/session": () => (signedIn ? json(200, EXPORTER_SESSION) : signedOut),
      "GET /v1/auth/demo-users": json(200, DEMO_USERS),
      "POST /v1/auth/demo-sign-in": ({ body }) => {
        expect(body).toEqual({ userId: "demo-exporter" });
        signedIn = true;
        return new Response(null, { status: 204 });
      },
    });
    renderApp(<SignInPanel />);

    await userEvent.click(await screen.findByRole("button", { name: /Exporter/ }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/exporter"));
    expect(calls.some((call) => call.key === "POST /v1/auth/demo-sign-in")).toBe(true);
  });

  it("returns to the page that sent the user here, if their role may open it", async () => {
    search = "next=%2Fexporter%2Ffinancing";
    stubApi({
      "GET /v1/auth/session": json(200, EXPORTER_SESSION),
      "GET /v1/auth/demo-users": json(200, []),
    });
    renderApp(<SignInPanel />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/exporter/financing"));
  });

  it("ignores a return address that points off the site", async () => {
    search = "next=https%3A%2F%2Fevil.example%2Fexporter";
    stubApi({
      "GET /v1/auth/session": json(200, EXPORTER_SESSION),
      "GET /v1/auth/demo-users": json(200, []),
    });
    renderApp(<SignInPanel />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/exporter"));
  });

  it("says the same thing for a wrong email and a wrong password", async () => {
    stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": json(200, []),
      "POST /v1/auth/sign-in": problem(401, "unauthenticated", {
        detail: "no such user: ayesha@ceylon-leaf.example",
      }),
    });
    renderApp(<SignInPanel />);
    await fillAndSubmit();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Email or password is incorrect.");
    expect(alert).not.toHaveTextContent(/no such user/);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("says how long to wait after too many attempts", async () => {
    const tooMany = { type: "urn:clearshade:problem:rate-limited", title: "Slow down", status: 429 };
    stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": json(200, []),
      // The wait travels in the Retry-After header.
      "POST /v1/auth/sign-in": json(429, tooMany, { "retry-after": "30" }),
    });
    renderApp(<SignInPanel />);
    await fillAndSubmit();
    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts, try again in 30 seconds.");
  });

  it("explains an unreachable API and never shows a raw error", async () => {
    stubApi({ "GET /v1/auth/session": signedOut, "GET /v1/auth/demo-users": json(200, []) });
    renderApp(<SignInPanel />);
    await waitFor(() => expect(document.querySelector(".skeleton")).toBeNull());
    await fillAndSubmit();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/cannot reach ClearShade/i);
    expect(alert).not.toHaveTextContent(/TypeError|Unexpected request/);
  });

  it("shows the request ID when the server fails, and nothing of the failure itself", async () => {
    stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": json(200, []),
      "POST /v1/auth/sign-in": problem(500, "internal-error", {
        detail: "pg: connection refused at 10.0.0.5",
        requestId: "req-5e5e5e5e",
      }),
    });
    renderApp(<SignInPanel />);
    await fillAndSubmit();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Request ID: req-5e5e5e5e");
    expect(alert).not.toHaveTextContent(/pg:|10\.0\.0\.5/);
  });

  it("checks the form before sending anything", async () => {
    const { calls } = stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": json(200, []),
    });
    renderApp(<SignInPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByText(/enter your email address/i)).toBeVisible();
    expect(screen.getByText("Enter your password")).toBeVisible();
    expect(screen.getByLabelText("Email")).toHaveAttribute("aria-invalid", "true");
    expect(calls.some((call) => call.key.startsWith("POST"))).toBe(false);
  });

  it("has no serious accessibility problems, with and without an error showing", async () => {
    stubApi({
      "GET /v1/auth/session": signedOut,
      "GET /v1/auth/demo-users": json(200, DEMO_USERS),
      "POST /v1/auth/sign-in": problem(401, "unauthenticated"),
    });
    const { container } = renderApp(<SignInPanel />);
    await screen.findByRole("button", { name: /Carrier/ });
    expect(await seriousViolations(container)).toEqual([]);

    await fillAndSubmit();
    await screen.findByRole("alert");
    expect(await seriousViolations(container)).toEqual([]);
  });
});
