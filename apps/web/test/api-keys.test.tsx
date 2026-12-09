import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { ApiKeys } from "@/app/(portal)/carrier/api-keys/api-keys";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { carrierSession } from "./title-fixtures";

// Built in pieces so that no scanner mistakes a made-up key for a real one.
const NEW_KEY = ["cs", "test", "Mh7wQ2made", "up", "for", "a", "test", "only"].join("_");

const key = (overrides: Record<string, unknown> = {}) => ({
  id: "key-1",
  name: "Booking system",
  prefix: "cs_test_Zq3v",
  scopes: ["title:issue"],
  createdAt: "2026-11-18T13:52:00.000Z",
  lastUsedAt: "2026-12-09T08:52:00.000Z",
  revokedAt: null,
  ...overrides,
});
const revoked = key({
  id: "key-2",
  name: "Port agent pilot",
  prefix: "cs_test_b81K",
  scopes: ["title:issue", "title:approve-surrender"],
  lastUsedAt: null,
  revokedAt: "2026-11-09T13:52:00.000Z",
});

const SESSION = { "GET /v1/auth/session": json(200, carrierSession({ orgAdmin: true })) };

describe("the carrier's API keys", () => {
  it("lists each key by its prefix, never the key", async () => {
    stubApi({ ...SESSION, "GET /v1/api-keys": json(200, [key(), revoked]) });
    const { container } = renderApp(<ApiKeys />);

    const table = await screen.findByRole("table", { name: "API keys" });
    const [active, old] = within(table).getAllByRole("row").slice(1);
    expect(within(active!).getByText("Booking system")).toBeVisible();
    expect(within(active!).getByText(/^cs_test_Zq3v/)).toBeVisible();
    expect(within(active!).getByText("Issue titles")).toBeVisible();
    expect(within(active!).getByText("Active")).toBeVisible();
    expect(within(active!).getByRole("button", { name: "Revoke the key Booking system" })).toBeEnabled();

    expect(within(old!).getByText("Approve surrenders")).toBeVisible();
    expect(within(old!).getByText("Never")).toBeVisible();
    expect(within(old!).getByText("Revoked")).toBeVisible();
    expect(within(old!).queryByRole("button")).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("shows a new key once, and forgets it when the dialog closes", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    let created = false;
    const { calls } = stubApi({
      ...SESSION,
      "GET /v1/api-keys": () =>
        json(
          200,
          created ? [key({ id: "key-3", name: "Terminal system", prefix: "cs_test_Mh7w" }), key()] : [key()],
        ),
      "POST /v1/api-keys": () => {
        created = true;
        return json(201, {
          ...key({ id: "key-3", name: "Terminal system", prefix: "cs_test_Mh7w" }),
          key: NEW_KEY,
        });
      },
    });
    const { container } = renderApp(<ApiKeys />);
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "Create a key" }));
    const form = await screen.findByRole("dialog", { name: "Create a key" });
    await user.type(within(form).getByLabelText("Name"), "Terminal system");
    await user.click(within(form).getByRole("checkbox", { name: "Approve surrenders" }));
    await user.click(within(form).getByRole("button", { name: "Create the key" }));

    const shown = await screen.findByRole("dialog", { name: "Copy your new key" });
    expect(within(shown).getByLabelText("The new API key")).toHaveTextContent(NEW_KEY);
    expect(within(shown).getByText("You will not see this key again.")).toBeVisible();

    const sent = calls.find((call) => call.key === "POST /v1/api-keys")!;
    expect(JSON.parse(sent.init!.body as string)).toEqual({
      name: "Terminal system",
      scopes: ["title:issue", "title:approve-surrender"],
    });

    await user.click(within(shown).getByRole("button", { name: "Copy the new API key" }));
    expect(writeText).toHaveBeenCalledWith(NEW_KEY);

    await user.click(within(shown).getByRole("button", { name: "Done" }));
    // The keyboard focus goes back to the button that opened the dialog, not to the top of the page.
    await waitFor(() => expect(screen.getByRole("button", { name: "Create a key" })).toHaveFocus());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Only the prefix is left, on the page and in anything the page stored.
    expect(document.body.innerHTML).not.toContain(NEW_KEY);
    expect(container.innerHTML).not.toContain(NEW_KEY);
    expect(await screen.findByText(/^cs_test_Mh7w/)).toBeVisible();
    expect(JSON.stringify({ ...localStorage })).not.toContain(NEW_KEY);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(NEW_KEY);

    // Opening the dialog again starts with an empty form, not with the old key.
    await user.click(screen.getByRole("button", { name: "Create a key" }));
    const again = await screen.findByRole("dialog", { name: "Create a key" });
    expect(within(again).getByLabelText("Name")).toHaveValue("");
    expect(document.body.innerHTML).not.toContain(NEW_KEY);
  });

  it("does not drop an uncopied key when the page behind the dialog is clicked", async () => {
    // A modal dialog turns pointer events off on the page behind it, so the check is skipped to press there.
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    stubApi({
      ...SESSION,
      "GET /v1/api-keys": json(200, [key()]),
      "POST /v1/api-keys": json(201, { ...key({ id: "key-3" }), key: NEW_KEY }),
    });
    renderApp(<ApiKeys />);
    await screen.findByRole("table");

    // The form may be dismissed by a press outside it: nothing is lost.
    await user.click(screen.getByRole("button", { name: "Create a key" }));
    await screen.findByRole("dialog", { name: "Create a key" });
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Create a key" }));
    const form = await screen.findByRole("dialog", { name: "Create a key" });
    await user.type(within(form).getByLabelText("Name"), "Terminal system");
    await user.click(within(form).getByRole("button", { name: "Create the key" }));
    const shown = await screen.findByRole("dialog", { name: "Copy your new key" });

    // The same press must not throw away a key that can never be shown again.
    await user.click(document.body);
    await user.click(document.body);
    expect(shown).toBeVisible();
    expect(within(shown).getByLabelText("The new API key")).toHaveTextContent(NEW_KEY);
  });

  it("asks for a name and at least one permission", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({ ...SESSION, "GET /v1/api-keys": json(200, []) });
    renderApp(<ApiKeys />);
    await screen.findByRole("heading", { name: "No API keys yet" });

    await user.click(screen.getByRole("button", { name: "Create a key" }));
    const form = await screen.findByRole("dialog");
    await user.click(within(form).getByRole("checkbox", { name: "Issue titles" }));
    await user.click(within(form).getByRole("button", { name: "Create the key" }));

    expect(within(form).getByText("Give the key a name, such as the system that will use it")).toBeVisible();
    expect(within(form).getByText("Choose at least one thing the key may do")).toBeVisible();
    expect(within(form).getByLabelText("Name")).toHaveAttribute("aria-invalid", "true");
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
  });

  it("explains a refusal to create a key", async () => {
    const user = userEvent.setup();
    stubApi({
      ...SESSION,
      "GET /v1/api-keys": json(200, []),
      "POST /v1/api-keys": problem(403, "forbidden"),
    });
    renderApp(<ApiKeys />);
    await screen.findByRole("heading", { name: "No API keys yet" });

    await user.click(screen.getByRole("button", { name: "Create a key" }));
    const form = await screen.findByRole("dialog");
    await user.type(within(form).getByLabelText("Name"), "Terminal system");
    await user.click(within(form).getByRole("button", { name: "Create the key" }));

    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "The key was not created. Your role does not allow this action.",
    );
  });

  it("revokes a key only after confirmation", async () => {
    const user = userEvent.setup();
    let isRevoked = false;
    const { calls } = stubApi({
      ...SESSION,
      "GET /v1/api-keys": () => json(200, [key(isRevoked ? { revokedAt: "2026-12-09T10:00:00.000Z" } : {})]),
      "POST /v1/api-keys/key-1/revoke": () => {
        isRevoked = true;
        return new Response(null, { status: 204 });
      },
    });
    renderApp(<ApiKeys />);
    await screen.findByRole("table");

    await user.click(screen.getByRole("button", { name: "Revoke the key Booking system" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Revoke this key?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);

    await user.click(screen.getByRole("button", { name: "Revoke the key Booking system" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke the key" }),
    );
    expect(await screen.findByText("Revoked")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Revoke/ })).toBeNull();
  });

  it("is read-only for someone who does not administer the organisation", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, carrierSession({ orgAdmin: false })),
      "GET /v1/api-keys": json(200, [key()]),
    });
    renderApp(<ApiKeys />);

    await screen.findByRole("table");
    expect(await screen.findByText(/Only your organisation’s admin can create or revoke keys/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Create a key" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Revoke/ })).toBeNull();
  });

  it("shows loading, then an error with a retry", async () => {
    const user = userEvent.setup();
    let down = true;
    stubApi({
      ...SESSION,
      "GET /v1/api-keys": () => (down ? problem(503, "internal-error") : json(200, [key()])),
    });
    renderApp(<ApiKeys />);

    expect(screen.getByText("Loading API keys")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "The API keys could not be loaded" })).toBeVisible();
    down = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("table")).toBeVisible();
  });
});
