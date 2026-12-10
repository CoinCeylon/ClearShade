import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ShipmentCheckSchema } from "../src/api/loans";

import {
  AT,
  BANK_B,
  bodyOf,
  HASH,
  json,
  problem,
  renderConsole,
  seriousViolations,
  SESSION,
  stubNode,
  whereAmI,
} from "./helpers";

const base = { "GET /api/config": json(200, BANK_B), "GET /api/me": json(200, SESSION) };
const PATH = "POST /api/shipments/check";
const FREE = { carrierRegistered: true, registry: { result: "free", checkedAt: AT }, title: null };
const FINANCED_ACTIVE = {
  carrierRegistered: true,
  registry: { result: "already_financed", checkedAt: AT },
  title: { titleId: HASH("e"), state: "active", blockHeight: 3402118 },
};

async function ask(user: ReturnType<typeof userEvent.setup>, carrier: string, bill: string) {
  await user.type(await screen.findByLabelText("Carrier code"), carrier);
  await user.type(screen.getByLabelText("Bill of lading number"), bill);
  await user.click(screen.getByRole("button", { name: "Check the shipment" }));
}

describe("the answer to a shipment check", () => {
  it("is read without anything a node might add about the claim", () => {
    const said = {
      ...FINANCED_ACTIVE,
      registry: {
        ...FINANCED_ACTIVE.registry,
        lender: "Bank A (Colombo)",
        expiresAt: "2027-03-11T00:00:00.000Z",
      },
      claim: { registeredAt: "2026-12-06T08:30:00.000Z" },
    };
    expect(ShipmentCheckSchema.parse(said)).toEqual(FINANCED_ACTIVE);
  });
});

describe("checking a shipment", () => {
  it("says a shipment is free, and that a paper bill has no title", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...base, [PATH]: json(200, FREE) });
    renderConsole("/check");
    await ask(user, "solu", " SOLU-CMB-2612-0031 ");

    const heading = await screen.findByRole("heading", { name: "Not financed" });
    expect(heading).toBeVisible();
    expect(screen.getByText("No member bank has a live claim on this shipment.")).toBeVisible();
    expect(screen.getByText(/No title on Cardano for this bill number/)).toBeVisible();
    // The carrier code is sent in capitals; the bill number as typed, without the spaces around it.
    const sent = calls.filter((call) => call.key === PATH);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0])).toEqual({ carrierCode: "SOLU", blNumber: "SOLU-CMB-2612-0031" });
    expect(new Headers(sent[0]?.init?.headers).get("x-csrf-token")).toBe(SESSION.csrfToken);
    // Focus goes to the answer.
    await waitFor(() => expect(heading.closest("[tabindex='-1']")).toHaveFocus());
    expect(document.title).toBe("Check a shipment · Bank B (Colombo)");
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("keeps the bill number out of the address, the browser's stores and every URL it calls", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode({ ...base, [PATH]: json(200, FREE) });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0031");
    await screen.findByRole("heading", { name: "Not financed" });

    expect(whereAmI()).toBe("/check");
    expect(calls.every((call) => !call.url.includes("2612"))).toBe(true);
    expect(document.querySelector('[href*="2612"], [src*="2612"], [action*="2612"]')).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain("2612");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("2612");
    expect(document.cookie).not.toContain("2612");
  });

  it("shows a shipment that is financed while its title is still Active, and nothing else about the claim", async () => {
    const user = userEvent.setup();
    const said = {
      ...FINANCED_ACTIVE,
      registry: {
        ...FINANCED_ACTIVE.registry,
        lender: "Bank A (Colombo)",
        registeredAt: "2026-12-06T08:30:00.000Z",
        expiresAt: "2027-03-11T00:00:00.000Z",
        tenorDays: 67,
      },
    };
    stubNode({ ...base, [PATH]: json(200, said) });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0009");

    expect(await screen.findByRole("heading", { name: "Already financed by a member bank" })).toBeVisible();
    expect(screen.getByText("ClearShade cannot tell you which bank.")).toBeVisible();
    const title = screen.getByRole("heading", { name: "Title on Cardano" }).parentElement!;
    expect(within(title).getByText("Active")).toBeVisible();
    expect(within(title).getByText("eeeeeeee…eeeeee")).toBeVisible();
    expect(within(title).getByText("Read at block 3,402,118")).toBeVisible();
    expect(
      screen.getByText(/The title is still Active on Cardano\. Cardano alone would not have shown/),
    ).toBeVisible();

    const page = document.body.textContent ?? "";
    for (const secret of ["Bank A", "6 Dec 2026", "11 Mar 2027", "2027", "67"])
      expect(page).not.toContain(secret);
  });

  it("does not add the Cardano remark when the title is pledged", async () => {
    const user = userEvent.setup();
    stubNode({
      ...base,
      [PATH]: json(200, { ...FINANCED_ACTIVE, title: { titleId: HASH("e"), state: "pledged" } }),
    });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0017");

    await screen.findByRole("heading", { name: "Already financed by a member bank" });
    expect(screen.getByText("Pledged")).toBeVisible();
    expect(screen.queryByText(/Cardano alone would not have shown/)).toBeNull();
  });

  it("does not add the Cardano remark for a free shipment whose title is Active", async () => {
    const user = userEvent.setup();
    stubNode({ ...base, [PATH]: json(200, { ...FREE, title: { titleId: HASH("e"), state: "active" } }) });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0017");

    await screen.findByRole("heading", { name: "Not financed" });
    expect(screen.getByText("Active")).toBeVisible();
    expect(screen.queryByText(/Cardano alone would not have shown/)).toBeNull();
  });

  it("says when the registry could not be read, and when the carrier is not registered", async () => {
    const user = userEvent.setup();
    let answer: object = { ...FREE, registry: { result: "unknown", checkedAt: AT } };
    stubNode({ ...base, [PATH]: () => json(200, answer) });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0031");
    expect(
      await screen.findByRole("heading", { name: "Your node could not read the financing registry" }),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Not financed" })).toBeNull();

    answer = { carrierRegistered: false, registry: { result: "unknown", checkedAt: AT }, title: null };
    await user.click(screen.getByRole("button", { name: "Check the shipment" }));
    expect(
      await screen.findByRole("heading", { name: "This carrier code is not in the consortium registry" }),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Title on Cardano" })).toBeNull();
  });

  it("asks for both fields, refuses characters a bill number cannot have, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = stubNode(base);
    renderConsole("/check");
    await user.click(await screen.findByRole("button", { name: "Check the shipment" }));

    expect(screen.getByText("Enter the carrier code")).toBeVisible();
    expect(screen.getByText("Enter the bill of lading number")).toBeVisible();
    expect(screen.getByLabelText("Carrier code")).toHaveFocus();
    expect(screen.getByLabelText("Carrier code")).toHaveAttribute("aria-invalid", "true");

    await user.type(screen.getByLabelText("Carrier code"), "S");
    await user.type(screen.getByLabelText("Bill of lading number"), "SOLU/2612?x=1");
    await user.click(screen.getByRole("button", { name: "Check the shipment" }));
    expect(screen.getByText(/Enter the carrier’s registry code: 2 to 10 letters or digits/)).toBeVisible();
    expect(screen.getByText("Use letters and digits only, up to 40 characters")).toBeVisible();

    await user.clear(screen.getByLabelText("Carrier code"));
    await user.type(screen.getByLabelText("Carrier code"), "SOLU");
    await user.click(screen.getByRole("button", { name: "Check the shipment" }));
    expect(screen.getByLabelText("Bill of lading number")).toHaveFocus();

    // Letters and digits only, but longer than any bill number.
    await user.clear(screen.getByLabelText("Bill of lading number"));
    await user.type(screen.getByLabelText("Bill of lading number"), "A".repeat(41));
    await user.click(screen.getByRole("button", { name: "Check the shipment" }));
    expect(screen.getByText("Use letters and digits only, up to 40 characters")).toBeVisible();
    expect(calls.some((call) => call.key === PATH)).toBe(false);
  });

  it("labels an answer with what was asked, even after the fields are edited", async () => {
    const user = userEvent.setup();
    stubNode({ ...base, [PATH]: json(200, FREE) });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0031");
    const heading = await screen.findByRole("heading", { name: "Not financed" });

    await user.clear(screen.getByLabelText("Bill of lading number"));
    await user.type(screen.getByLabelText("Bill of lading number"), "OTHER-1");
    expect(heading.parentElement).toHaveTextContent("Carrier SOLU, bill number SOLU-CMB-2612-0031");
  });

  it("says when the check failed, and shows no answer", async () => {
    const user = userEvent.setup();
    stubNode({ ...base, [PATH]: problem(503, "The Midnight indexer is not answering") });
    renderConsole("/check");
    await ask(user, "SOLU", "SOLU-CMB-2612-0031");

    expect(await screen.findByRole("alert")).toHaveTextContent("The shipment was not checked.");
    expect(screen.queryByRole("heading", { name: "Not financed" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Already financed by a member bank" })).toBeNull();
  });
});
