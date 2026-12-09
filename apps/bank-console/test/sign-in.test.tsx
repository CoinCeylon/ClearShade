import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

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

type Routes = Parameters<typeof stubNode>[0];

/** A node on which nobody is signed in until `POST /api/auth/sign-in` succeeds. */
function node(signIn: Routes[string], config = BANK_A) {
  let session: unknown;
  return stubNode({
    "GET /api/config": json(200, config),
    "GET /api/auth/session": () => (session ? json(200, session) : problem(401)),
    "POST /api/auth/sign-in": async (request) => {
      const response = await (typeof signIn === "function" ? signIn(request) : signIn);
      if (response.ok) session = SESSION;
      return response;
    },
  });
}

async function fill(user: ReturnType<typeof userEvent.setup>, email: string, password: string) {
  await user.type(await screen.findByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), password);
}

const sent = (calls: ReturnType<typeof stubNode>["calls"]) =>
  calls
    .filter((call) => call.key === "POST /api/auth/sign-in")
    .map((call) => JSON.parse(call.init!.body as string) as unknown);

describe("sign-in", () => {
  it("shows whose console this is before anyone signs in", async () => {
    node(json(200, SESSION), BANK_B);
    renderConsole("/sign-in");

    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent("Bank B (Colombo)");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Bank console");
    expect(document.documentElement.dataset.theme).toBe("bank-b");
    expect(document.title).toBe("Sign in · Bank B (Colombo)");
    expect(screen.getByText("Private to your bank")).toBeVisible();
    expect(screen.getByText("This console talks only to your bank’s own node.")).toBeVisible();
    expect(screen.getByRole("contentinfo")).toHaveTextContent(
      `Served by your bank node at ${window.location.origin}`,
    );
    expect(await screen.findByRole("form", { name: "Sign in" })).toBeVisible();
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("asks for both fields before sending anything", async () => {
    const user = userEvent.setup();
    const { calls } = node(json(200, SESSION));
    renderConsole("/sign-in");

    await user.click(await screen.findByRole("button", { name: "Sign in" }));

    expect(screen.getByText("Enter your email address, like name@bank.example")).toBeVisible();
    expect(screen.getByText("Enter your password")).toBeVisible();
    expect(screen.getByLabelText("Email")).toHaveFocus();
    expect(screen.getByLabelText("Email")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Password")).toHaveAttribute("aria-invalid", "true");
    expect(sent(calls)).toEqual([]);
    expect(await seriousViolations(document.body)).toEqual([]);

    // With the email fixed, the focus goes to the field that is still wrong.
    await user.type(screen.getByLabelText("Email"), "officer@bank-a.example");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(screen.queryByText(/Enter your email address/)).toBeNull();
    expect(screen.getByLabelText("Password")).toHaveFocus();
    expect(sent(calls)).toEqual([]);
  });

  it("signs in with the keyboard alone and opens the bank's first page", async () => {
    const user = userEvent.setup();
    const { calls } = node(json(200, SESSION));
    renderConsole("/sign-in");

    await fill(user, " officer@bank-a.example ", "a fictional password");
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
    expect(whereAmI()).toBe("/inbox");
    expect(screen.getByText("Nimali Perera")).toBeVisible();
    expect(sent(calls)).toEqual([{ email: "officer@bank-a.example", password: "a fictional password" }]);
    expect(calls.every((call) => call.url.startsWith("/api/"))).toBe(true);
  });

  it("shows that it is working, and cannot be sent twice", async () => {
    const user = userEvent.setup();
    let answer: (response: Response) => void = () => {};
    const { calls } = node(() => new Promise<Response>((resolve) => (answer = resolve)));
    renderConsole("/sign-in");

    await fill(user, "officer@bank-a.example", "a fictional password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    const button = await screen.findByRole("button", { name: "Signing in" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    await user.keyboard("{Enter}");
    expect(sent(calls)).toHaveLength(1);

    answer(json(200, SESSION));
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
  });

  it("says the same thing for a wrong email and a wrong password, and clears the password", async () => {
    const user = userEvent.setup();
    const { calls } = node(problem(401, "Email or password is incorrect"));
    renderConsole("/sign-in");

    await fill(user, "officer@bank-a.example", "the wrong password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The email or the password is not right.");
    expect(screen.getByRole("alert")).not.toHaveTextContent(/session has ended/i);
    await waitFor(() => expect(screen.getByLabelText("Password")).toHaveValue(""));
    expect(screen.getByLabelText("Password")).toHaveFocus();
    expect(screen.getByLabelText("Email")).toHaveValue("officer@bank-a.example");
    expect(whereAmI()).toBe("/sign-in");
    expect(sent(calls)).toHaveLength(1);
  });

  it("says how long to wait after too many attempts", async () => {
    const user = userEvent.setup();
    node(problem(429, "Too many attempts", { "retry-after": "37" }));
    renderConsole("/sign-in");

    await fill(user, "officer@bank-a.example", "a fictional password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Too many attempts. Try again in 37 seconds.");
    // The password is kept: it was not refused, only not looked at.
    expect(screen.getByLabelText("Password")).toHaveValue("a fictional password");
  });

  it("says the node is not responding, and can be tried again", async () => {
    const user = userEvent.setup();
    let down = true;
    const { calls } = node(() =>
      down ? Promise.reject(new TypeError("Failed to fetch")) : json(200, SESSION),
    );
    renderConsole("/sign-in");

    await fill(user, "officer@bank-a.example", "a fictional password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Your bank node is not responding.");
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();

    down = false;
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
    expect(sent(calls)).toHaveLength(2);
  });

  it("goes back to the page the officer asked for", async () => {
    const user = userEvent.setup();
    node(json(200, SESSION));
    renderConsole(`/sign-in?next=${encodeURIComponent("/claims")}`);

    await fill(user, "officer@bank-a.example", "a fictional password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("heading", { name: "Claims" })).toBeVisible();
    expect(whereAmI()).toBe("/claims");
  });

  it.each(["https://evil.example/", "//evil.example/claims", "/nothing-here"])(
    "ignores next=%s and opens the first page",
    async (next) => {
      const user = userEvent.setup();
      node(json(200, SESSION));
      renderConsole(`/sign-in?next=${encodeURIComponent(next)}`);

      await fill(user, "officer@bank-a.example", "a fictional password");
      await user.click(screen.getByRole("button", { name: "Sign in" }));

      expect(await screen.findByRole("heading", { name: "Inbox" })).toBeVisible();
      expect(whereAmI()).toBe("/inbox");
    },
  );

  it("skips the form for an officer who is already signed in", async () => {
    stubNode({ "GET /api/config": json(200, BANK_C), "GET /api/auth/session": json(200, SESSION) });
    renderConsole("/sign-in");

    expect(await screen.findByRole("heading", { name: "Mode A releases" })).toBeVisible();
    expect(whereAmI()).toBe("/releases");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("never puts the password anywhere but the request to its own node", async () => {
    const user = userEvent.setup();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { calls } = node(json(200, SESSION));
    renderConsole("/sign-in");

    await fill(user, "officer@bank-a.example", "a fictional password");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByRole("heading", { name: "Inbox" });

    expect(setItem).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
    expect(document.body.innerHTML).not.toContain("a fictional password");
    expect(whereAmI()).not.toContain("fictional");
    expect(calls.filter((call) => JSON.stringify(call.init?.body ?? "").includes("fictional"))).toHaveLength(
      1,
    );
    setItem.mockRestore();
  });
});
