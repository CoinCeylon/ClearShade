import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { FinancingList } from "@/app/(portal)/exporter/financing/financing-list";
import { FinancingForm } from "@/app/(portal)/exporter/titles/[id]/financing/new/financing-form";

import {
  ALL_DOCUMENTS,
  BANK_A,
  BANK_B,
  CHECK_ID,
  checkSummary,
  signedCheck,
  storedDocument,
} from "./check-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { BL_SALT, exporterSession, EXPORTER, HOLDER_KEY, titleDetail, TITLE_ID } from "./title-fixtures";

type Routes = Parameters<typeof stubApi>[0];
type User = ReturnType<typeof userEvent.setup>;

const holder = { organisationId: EXPORTER.id, name: EXPORTER.name, keyHash: HOLDER_KEY };
const SEND = "POST /v1/financing-requests";
const CHECK = signedCheck();
/** Words a loan's terms would be sent under. None may appear in a request. */
const LOAN_TERMS = /amount|price|tenor|rate|principal|interest/i;

function page(title: Record<string, unknown> = {}, more: Routes = {}) {
  return stubApi({
    "GET /v1/auth/session": json(200, exporterSession()),
    [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder, ...title })),
    "GET /v1/banks": json(200, [BANK_A, BANK_B]),
    "GET /v1/checks": json(200, { items: [checkSummary()] }),
    [`GET /v1/checks/${CHECK_ID}`]: json(200, CHECK),
    [`GET /v1/titles/${TITLE_ID}/documents`]: json(200, { items: ALL_DOCUMENTS }),
    [SEND]: json(201, { id: "fr-9" }),
    ...more,
  });
}

async function open() {
  const rendered = renderApp(<FinancingForm id={TITLE_ID} />);
  await screen.findByLabelText("Bank");
  return rendered;
}

const sent = (calls: ReturnType<typeof stubApi>["calls"]) =>
  calls
    .filter((call) => call.key === SEND)
    .map((call) => ({
      body: JSON.parse(call.init!.body as string) as Record<string, unknown>,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));

const send = () => screen.getByRole("button", { name: /^Send the request/ });
const choose = async (user: User, bank: string, kind: string) => {
  await user.selectOptions(screen.getByLabelText("Bank"), bank);
  await user.click(screen.getByLabelText(kind));
};

describe("the financing request form", () => {
  it("offers the member banks by name and city, and has no field for an amount", async () => {
    page();
    const { container } = await open();

    const options = within(screen.getByLabelText("Bank"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual(["Choose…", "Bank A (Colombo)", "Bank B (Colombo)"]);
    expect(screen.getByText("Shared with the bank you choose, and with no other bank.")).toBeVisible();

    // A bank, a kind of finance and, later, a consent. Nothing about the loan itself.
    const controls = Array.from(container.querySelectorAll("input, select, textarea"));
    expect(controls.map((control) => control.id)).toEqual([
      "financing-bank",
      "financing-kind-title",
      "financing-kind-invoice",
    ]);
    expect(screen.queryByLabelText(LOAN_TERMS)).toBeNull();
    expect(send()).toBeDisabled();
    expect(send()).toHaveAccessibleDescription("Choose a bank and a kind of finance.");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("names the bank and what it receives, and sends nothing until the box is ticked", async () => {
    const user = userEvent.setup();
    const { calls } = page();
    await open();

    await choose(user, "Bank A (Colombo)", "Against this title (pledge)");

    const consent = await screen.findByText(/^You are sharing with/);
    expect(within(consent).getByText("Bank A (Colombo)").tagName).toBe("STRONG");
    expect(consent).toHaveTextContent(
      "only: the AI check report (hash " +
        `${CHECK.reportHash.slice(0, 8)}…${CHECK.reportHash.slice(-6)}), the bill of lading number and its salt for title`,
    );
    expect(consent).toHaveTextContent("ClearShade, the platform operator, will know you asked this bank.");
    expect(consent).toHaveTextContent("are never stored by ClearShade.");
    // The salt is named, never shown.
    expect(document.body).not.toHaveTextContent(BL_SALT);

    const box = screen.getByLabelText("I agree to share this with Bank A (Colombo).");
    expect(box).not.toBeChecked();
    expect(send()).toBeDisabled();
    expect(send()).toHaveAccessibleDescription("Tick the box above to send the request.");
    await user.click(send());
    expect(sent(calls)).toHaveLength(0);

    await user.click(box);
    expect(send()).toBeEnabled();
    await user.click(send());

    const heading = await screen.findByRole("heading", { name: "Request sent to Bank A (Colombo)" });
    expect(heading).toHaveFocus();
    const requests = sent(calls);
    expect(requests).toHaveLength(1);
    // Exactly this, and nothing about the loan.
    expect(requests[0]!.body).toEqual({
      instrument: "title",
      titleId: TITLE_ID,
      bankOrganisationId: BANK_A.id,
      checkId: CHECK_ID,
      consent: true,
    });
    expect(Object.keys(requests[0]!.body).filter((key) => LOAN_TERMS.test(key))).toEqual([]);
    expect(requests[0]!.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("clears the consent when the bank or the kind of finance changes", async () => {
    const user = userEvent.setup();
    page();
    await open();

    await choose(user, "Bank A (Colombo)", "Against this title (pledge)");
    await user.click(await screen.findByLabelText("I agree to share this with Bank A (Colombo)."));
    expect(send()).toBeEnabled();

    // The tick was for Bank A. It does not carry over to Bank B.
    await user.selectOptions(screen.getByLabelText("Bank"), "Bank B (Colombo)");
    const box = screen.getByLabelText("I agree to share this with Bank B (Colombo).");
    expect(box).not.toBeChecked();
    expect(send()).toBeDisabled();

    await user.click(box);
    expect(send()).toBeEnabled();
    await user.click(screen.getByLabelText("Invoice finance"));
    expect(screen.getByLabelText("I agree to share this with Bank B (Colombo).")).not.toBeChecked();
    expect(send()).toBeDisabled();
  });

  it("sends an invoice-finance request with the invoice and the bill number, and no check or salt", async () => {
    const user = userEvent.setup();
    const { calls } = page();
    await open();

    await choose(user, "Bank B (Colombo)", "Invoice finance");
    const consent = await screen.findByText(/^You are sharing with/);
    expect(consent).toHaveTextContent("only: the commercial invoice (SHA-256");
    expect(consent).toHaveTextContent("the carrier code and the bill of lading number of this shipment");
    expect(consent).not.toHaveTextContent(/salt/);

    await user.click(screen.getByLabelText("I agree to share this with Bank B (Colombo)."));
    await user.click(send());
    await screen.findByRole("heading", { name: "Request sent to Bank B (Colombo)" });

    expect(sent(calls)[0]!.body).toEqual({
      instrument: "invoice",
      bankOrganisationId: BANK_B.id,
      invoiceDocumentId: storedDocument("invoice").id,
      carrierCode: "SOLU",
      blNumber: "SOLU2612040017",
      consent: true,
    });
  });

  it("offers only invoice finance for a title that is already pledged", async () => {
    const user = userEvent.setup();
    page({ status: "pledged", pledged: true });
    await open();

    const againstTitle = screen.getByLabelText("Against this title (pledge)");
    expect(againstTitle).toBeDisabled();
    expect(againstTitle).toHaveAccessibleDescription(
      "This title is already pledged to a lender, so it cannot be offered as security again.",
    );
    // The lender is not named anywhere.
    expect(screen.getByLabelText("Invoice finance")).toBeEnabled();
    await choose(user, "Bank B (Colombo)", "Invoice finance");
    expect(await screen.findByLabelText("I agree to share this with Bank B (Colombo).")).toBeVisible();
  });

  it("needs a completed check before the title can be offered as security", async () => {
    page(
      {},
      { "GET /v1/checks": json(200, { items: [checkSummary({ status: "queued", outcome: undefined })] }) },
    );
    await open();

    const againstTitle = screen.getByLabelText("Against this title (pledge)");
    expect(againstTitle).toBeDisabled();
    expect(againstTitle).toHaveAccessibleDescription(/this title has none yet/);
    expect(screen.getByRole("link", { name: "Upload documents and run a check" })).toHaveAttribute(
      "href",
      `/exporter/titles/${TITLE_ID}/documents`,
    );
  });

  it("keeps one idempotency key when a failed request is sent again", async () => {
    const user = userEvent.setup();
    let healthy = false;
    const { calls } = page(
      {},
      { [SEND]: () => (healthy ? json(201, { id: "fr-9" }) : problem(503, "service-unavailable")) },
    );
    await open();

    await choose(user, "Bank A (Colombo)", "Against this title (pledge)");
    await user.click(await screen.findByLabelText("I agree to share this with Bank A (Colombo)."));
    await user.click(send());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The request was not sent.");
    expect(alert).toHaveTextContent("Sending again will not ask the bank twice.");

    healthy = true;
    await user.click(screen.getByRole("button", { name: "Send the request again" }));
    await screen.findByRole("heading", { name: "Request sent to Bank A (Colombo)" });

    const requests = sent(calls);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.key).toBe(requests[1]!.key);
  });

  it("is not offered to an organisation that does not hold the title", async () => {
    page({ holder: { organisationId: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" } });
    renderApp(<FinancingForm id={TITLE_ID} />);
    expect(await screen.findByText("Only the holder of a title can ask a bank to finance it.")).toBeVisible();
    expect(screen.queryByLabelText("Bank")).toBeNull();
  });
});

describe("the exporter's financing list", () => {
  const REQUESTS = [
    {
      id: "fr-2",
      titleId: TITLE_ID,
      blNumber: "SOLU2612040017",
      bank: BANK_B,
      instrument: "invoice",
      status: "declined",
      reasonCode: "already_financed",
      createdAt: "2026-12-06T09:00:00.000Z",
    },
    {
      id: "fr-1",
      titleId: TITLE_ID,
      blNumber: "SOLU2612040017",
      bank: BANK_A,
      instrument: "title",
      status: "pledged",
      createdAt: "2026-12-05T09:00:00.000Z",
    },
  ];

  it("lists each request with its bank, kind and status, and no amount", async () => {
    stubApi({ "GET /v1/financing-requests": json(200, { items: REQUESTS }) });
    const { container } = renderApp(<FinancingList />);

    const table = within(await screen.findByRole("table", { name: "Financing requests" }));
    expect(table.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Bill of lading",
      "Bank",
      "Kind",
      "Status",
      "Sent",
    ]);
    const [, declined, pledged] = table.getAllByRole("row");
    expect(within(declined!).getByText("Bank B (Colombo)")).toBeVisible();
    expect(within(declined!).getByText("Invoice finance")).toBeVisible();
    expect(within(declined!).getByText("Declined")).toBeVisible();
    expect(
      within(declined!).getByText("The bank found that this shipment is already financed."),
    ).toBeVisible();
    expect(within(pledged!).getByText("Financed: title pledged")).toBeVisible();
    expect(screen.getByText("Off-chain")).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("has an empty state and a failure with a retry", async () => {
    const user = userEvent.setup();
    let healthy = false;
    stubApi({
      "GET /v1/financing-requests": () =>
        healthy ? json(200, { items: [] }) : problem(503, "service-unavailable", { requestId: "req-5" }),
    });
    renderApp(<FinancingList />);

    expect(await screen.findByText("Your financing requests could not be loaded")).toBeVisible();
    expect(screen.getByText(/req-5/)).toBeVisible();
    healthy = true;
    await user.click(screen.getByRole("button", { name: /Try again/ }));
    await waitFor(() => expect(screen.getByText("No financing requests yet")).toBeVisible());
  });
});
