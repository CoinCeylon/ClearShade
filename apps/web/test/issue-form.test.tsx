import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { IssueForm } from "@/app/(portal)/carrier/titles/new/issue-form";
import { EMPTY_ISSUE, validateIssue, type IssueValues } from "@/app/(portal)/carrier/titles/new/issue-fields";
import { MAX_BL_PDF_BYTES } from "@/lib/api/titles";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { EXPORTER, pdfFile, TITLE_ID, transaction, TX_HASH, urlOf } from "./title-fixtures";

const ORGANISATIONS = json(200, [
  EXPORTER,
  { id: "5e7e0d1b-0005-4000-8000-000000000005", name: "Kandy Spice" },
]);
const ISSUED = json(202, { titleId: TITLE_ID, transactionId: "tx-1", txHash: TX_HASH });

const VALID: IssueValues = {
  ...EMPTY_ISSUE,
  blNumber: "SOLU2612090021",
  vessel: { name: "Serendib Pearl", imo: "" },
  voyage: "049W",
  portOfLoading: "LKCMB",
  portOfDischarge: "DEHAM",
  shippedOnBoardDate: "2026-12-08",
  holderOrganisationId: EXPORTER.id,
  consignee: { name: "Hanse Tea Import GmbH", address: "" },
  containers: [{ value: "CSQU3054383" }],
};

async function fill(user: UserEvent) {
  await user.type(screen.getByLabelText("Bill of lading number"), VALID.blNumber);
  fireEvent.change(screen.getByLabelText("Shipped on board"), {
    target: { value: VALID.shippedOnBoardDate },
  });
  await user.type(screen.getByLabelText("Vessel"), VALID.vessel.name);
  await user.type(screen.getByLabelText("Voyage number"), VALID.voyage);
  await user.type(screen.getByLabelText("Port of loading"), "lkcmb");
  await user.type(screen.getByLabelText("Port of discharge"), "de ham");
  await user.selectOptions(await screen.findByLabelText("Shipper"), EXPORTER.name);
  await user.type(screen.getByLabelText("Consignee"), VALID.consignee.name);
  await user.type(screen.getByLabelText("Container 1"), "csqu 305438-3");
}

async function attach(file: File) {
  fireEvent.change(screen.getByLabelText("Bill of lading PDF"), { target: { files: [file] } });
  // The hash appears once the file has been read.
  await waitFor(() => expect(screen.queryByText("Reading the file…")).toBeNull());
}

const submitButton = () => screen.getByRole("button", { name: /^Issue the title/ });

/** The multipart bodies sent to `POST /v1/titles`, and the idempotency key of each. */
function issueCalls(calls: { key: string; init: RequestInit | undefined }[]) {
  return calls
    .filter((call) => call.key === "POST /v1/titles")
    .map((call) => {
      const body = call.init?.body as FormData;
      return {
        key: new Headers(call.init?.headers).get("idempotency-key"),
        contentType: new Headers(call.init?.headers).get("content-type"),
        data: JSON.parse(body.get("data") as string) as Record<string, unknown>,
        document: body.get("document") as File,
      };
    });
}

describe("the issue form's rules", () => {
  it("builds the API's request from what was typed", () => {
    const check = validateIssue(
      { ...VALID, portOfLoading: "lk cmb", containers: [{ value: "csqu 305438-3" }] },
      EXPORTER.name,
    );
    expect(check).toEqual({
      ok: true,
      request: {
        blNumber: "SOLU2612090021",
        vessel: { name: "Serendib Pearl" },
        voyage: "049W",
        portOfLoading: "LKCMB",
        portOfDischarge: "DEHAM",
        shipper: { name: EXPORTER.name },
        consignee: { name: "Hanse Tea Import GmbH" },
        containers: ["CSQU3054383"],
        shippedOnBoardDate: "2026-12-08",
        holderOrganisationId: EXPORTER.id,
      },
    });
  });

  it("includes the optional parts only when they are filled in", () => {
    const check = validateIssue(
      {
        ...VALID,
        vessel: { name: "Serendib Pearl", imo: "9321483" },
        shipper: { address: "12 Tea Lane, Colombo" },
        notifyParty: { name: "Elbe Forwarding", address: "" },
      },
      EXPORTER.name,
    );
    expect(check.ok && check.request.vessel).toEqual({ name: "Serendib Pearl", imo: "9321483" });
    expect(check.ok && check.request.shipper).toEqual({
      name: EXPORTER.name,
      address: "12 Tea Lane, Colombo",
    });
    expect(check.ok && check.request.notifyParty).toEqual({ name: "Elbe Forwarding" });
  });

  it("reports each problem against its field, in plain words", () => {
    const check = validateIssue(
      {
        ...EMPTY_ISSUE,
        blNumber: "SOLU 26*",
        vessel: { name: "", imo: "12" },
        portOfLoading: "Colombo",
        containers: [{ value: "CSQU3054384" }, { value: "" }, { value: "ABC" }],
      },
      undefined,
    );
    expect(check).toEqual({
      ok: false,
      errors: {
        blNumber: "Use letters, digits and separators such as - or / only, at most 64 characters",
        "vessel.name": "Enter the vessel's name",
        "vessel.imo": "An IMO number is 7 digits",
        voyage: "Enter the voyage number",
        portOfLoading: "Use the five-character UN/LOCODE, such as LKCMB for Colombo",
        portOfDischarge: "Enter the port of discharge",
        holderOrganisationId: "Choose the shipper",
        "consignee.name": "Enter the consignee's name",
        "containers.0.value":
          "The last digit does not match this container number. Check it against the bill.",
        "containers.1.value": "Enter the container number, or remove this row",
        "containers.2.value": "A container number is 4 letters and 7 digits, such as CSQU3054383",
        shippedOnBoardDate: "Enter the date the goods were shipped on board",
      },
    });
  });
});

describe("the issue form", () => {
  it("names every required field that is empty, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({ "GET /v1/organisations": ORGANISATIONS });
    const { container } = renderApp(<IssueForm />);
    await screen.findByRole("option", { name: EXPORTER.name });

    await user.click(submitButton());

    expect(await screen.findByText("Enter the bill of lading number")).toBeVisible();
    for (const message of [
      "Enter the date the goods were shipped on board",
      "Enter the vessel's name",
      "Enter the voyage number",
      "Enter the port of loading",
      "Enter the port of discharge",
      "Choose the shipper",
      "Enter the consignee's name",
      "Enter the container number, or remove this row",
      "Attach the bill of lading as a PDF",
    ])
      expect(screen.getByText(message)).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("10 fields need attention");

    // Each message is tied to its field, and the first field with a problem has the focus.
    const number = screen.getByLabelText("Bill of lading number");
    expect(number).toHaveAttribute("aria-invalid", "true");
    expect(number).toHaveAccessibleDescription("Enter the bill of lading number");
    expect(number).toHaveFocus();
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("clears a field's message once the field is corrected", async () => {
    const user = userEvent.setup();
    stubApi({ "GET /v1/organisations": ORGANISATIONS });
    renderApp(<IssueForm />);

    await user.click(submitButton());
    expect(await screen.findByText("Enter the voyage number")).toBeVisible();
    await user.type(screen.getByLabelText("Voyage number"), "049W");
    await waitFor(() => expect(screen.queryByText("Enter the voyage number")).toBeNull());
  });

  it.each([
    [
      "a file that is not a PDF",
      () => new File(["plain text"], "notes.txt", { type: "text/plain" }),
      /not a PDF/,
    ],
    [
      "a file with a PDF name but other contents",
      () => new File(["PK\u0003\u0004 zip"], "bill.pdf", { type: "application/pdf" }),
      /not a PDF/,
    ],
    ["an empty file", () => new File([], "bill.pdf", { type: "application/pdf" }), /is empty/],
    [
      "a PDF over the limit",
      () => {
        const file = pdfFile();
        Object.defineProperty(file, "size", { value: MAX_BL_PDF_BYTES + 1 });
        return file;
      },
      /larger than 10 MB/,
    ],
  ])("refuses %s in the browser", async (_name, make, message) => {
    const user = userEvent.setup();
    const { calls } = stubApi({ "GET /v1/organisations": ORGANISATIONS });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(make());

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByLabelText("Bill of lading PDF")).toHaveAttribute("aria-invalid", "true");

    await user.click(submitButton());
    expect(calls.filter((call) => call.key.startsWith("POST"))).toEqual([]);
  });

  it("shows the file's SHA-256, worked out in the browser", async () => {
    stubApi({ "GET /v1/organisations": ORGANISATIONS });
    renderApp(<IssueForm />);
    // sha256("%PDF-1.7\n") has this well-known start; the whole value is checked for form.
    await attach(new File(["%PDF-1.7\n"], "bill.pdf", { type: "application/pdf" }));
    expect(await screen.findByText("SHA-256 of bill.pdf")).toBeVisible();
    const hash = screen.getByText(/^[0-9a-f]{64}$/);
    const expected = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("%PDF-1.7\n"))),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    expect(hash).toHaveTextContent(expected);
  });

  it("sends the bill and the PDF as multipart, then follows the transaction", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": ISSUED,
      "GET /v1/transactions/tx-1": json(200, transaction("confirmed")),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile("SOLU2612090021.pdf"));
    await user.click(submitButton());

    const heading = await screen.findByRole("heading", { name: "The title is on its way to Cardano" });
    expect(heading).toHaveFocus();
    expect(screen.getByText(TITLE_ID)).toBeVisible();

    const [sent] = issueCalls(calls);
    expect(sent!.data).toEqual({
      blNumber: "SOLU2612090021",
      vessel: { name: "Serendib Pearl" },
      voyage: "049W",
      portOfLoading: "LKCMB",
      portOfDischarge: "DEHAM",
      shipper: { name: EXPORTER.name },
      consignee: { name: "Hanse Tea Import GmbH" },
      containers: ["CSQU3054383"],
      shippedOnBoardDate: "2026-12-08",
      holderOrganisationId: EXPORTER.id,
    });
    expect(sent!.document.name).toBe("SOLU2612090021.pdf");
    expect(sent!.key).toMatch(/^[0-9a-f-]{36}$/);
    // The browser writes the multipart boundary itself.
    expect(sent!.contentType).toBeNull();

    expect(await screen.findByText("Issue title: confirmed on Cardano.")).toBeVisible();
    expect(screen.getByRole("link", { name: "View the transaction on a block explorer" })).toHaveAttribute(
      "href",
      expect.stringContaining(TX_HASH),
    );
    expect(screen.getByRole("link", { name: "Print QR code" })).toHaveAttribute(
      "href",
      `/carrier/titles/${TITLE_ID}/print`,
    );
  });

  it("issues one title for a double click", async () => {
    const user = userEvent.setup();
    const { calls } = stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": ISSUED,
      "GET /v1/transactions/tx-1": json(200, transaction("built")),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile());

    await user.dblClick(submitButton());
    await screen.findByRole("heading", { name: "The title is on its way to Cardano" });
    expect(issueCalls(calls)).toHaveLength(1);
  });

  it("reuses the idempotency key when the same bill is sent again after a failure", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls, fetchStub } = stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": () => (attempts++ === 0 ? problem(503, "dependency-unavailable") : ISSUED),
      "GET /v1/transactions/tx-1": json(200, transaction("built")),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile());

    // The network drops: no answer at all.
    fetchStub.mockImplementationOnce(() => Promise.reject(new TypeError("Failed to fetch")));
    await user.click(submitButton());
    expect(await screen.findByText(/The title was not issued/)).toBeVisible();
    expect(screen.getByText("Issuing again will not create a second title for this bill.")).toBeVisible();

    // The server answers with an error.
    await user.click(screen.getByRole("button", { name: "Issue the title again" }));
    await waitFor(() => expect(attempts).toBe(1));
    await screen.findByText(/network service we rely on is not responding/);

    // Third time it goes through.
    await user.click(screen.getByRole("button", { name: "Issue the title again" }));
    await screen.findByRole("heading", { name: "The title is on its way to Cardano" });

    // All three attempts, the dropped one included, carried the same key.
    const keys = fetchStub.mock.calls
      .filter((call) => urlOf(call).endsWith("/v1/titles") && call[1]?.method === "POST")
      .map((call) => new Headers(call[1]?.headers).get("idempotency-key"));
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(issueCalls(calls)).toHaveLength(2);
  });

  it("uses a new key once the bill's details change", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls } = stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": () => (attempts++ === 0 ? problem(503, "dependency-unavailable") : ISSUED),
      "GET /v1/transactions/tx-1": json(200, transaction("built")),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile());

    await user.click(submitButton());
    await screen.findByText(/The title was not issued/);
    await user.type(screen.getByLabelText("Voyage number"), "A");
    await user.click(screen.getByRole("button", { name: "Issue the title again" }));
    await screen.findByRole("heading", { name: "The title is on its way to Cardano" });

    const [first, second] = issueCalls(calls);
    expect(second!.data.voyage).toBe("049WA");
    expect(second!.key).not.toBe(first!.key);
  });

  it("explains a carrier key that is not in the registry", async () => {
    const user = userEvent.setup();
    stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": problem(403, "carrier-not-in-registry", { requestId: "req-77" }),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile());
    await user.click(submitButton());

    const alert = await screen.findByText(/The title was not issued/);
    const notice = within(alert.closest("[role=alert]") as HTMLElement);
    expect(notice.getByText(/Your carrier key is not in the consortium registry/)).toBeVisible();
    expect(notice.getByText("req-77")).toBeVisible();
    // Sending the same thing again cannot help, so no promise about a retry is made.
    expect(screen.queryByText(/will not create a second title/)).toBeNull();
    expect(screen.queryByText(/carrier-not-in-registry|403/)).toBeNull();
  });

  it("puts the API's field errors beside the fields", async () => {
    const user = userEvent.setup();
    stubApi({
      "GET /v1/organisations": ORGANISATIONS,
      "POST /v1/titles": problem(400, "validation-error", {
        errors: [
          { path: "portOfDischarge", message: "expected a UN/LOCODE such as LKCMB" },
          { path: "containers.0", message: "container number check digit is wrong" },
        ],
      }),
    });
    renderApp(<IssueForm />);
    await fill(user);
    await attach(pdfFile());
    await user.click(submitButton());

    await screen.findByText(/The title was not issued/);
    expect(screen.getByLabelText("Port of discharge")).toHaveAccessibleDescription(
      "Use the five-character UN/LOCODE, such as LKCMB for Colombo",
    );
    expect(screen.getByLabelText("Container 1")).toHaveAccessibleDescription(
      "The last digit does not match this container number. Check it against the bill.",
    );
  });

  it("adds and removes container rows", async () => {
    const user = userEvent.setup();
    stubApi({ "GET /v1/organisations": ORGANISATIONS });
    renderApp(<IssueForm />);

    expect(screen.getByRole("button", { name: "Remove container 1" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Add a container" }));
    expect(screen.getByLabelText("Container 2")).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Remove container 1" }));
    expect(screen.queryByLabelText("Container 2")).toBeNull();
  });

  it("says so when the exporters cannot be loaded, and lets the user retry", async () => {
    const user = userEvent.setup();
    let down = true;
    stubApi({
      "GET /v1/organisations": () => (down ? problem(503, "dependency-unavailable") : ORGANISATIONS),
    });
    renderApp(<IssueForm />);

    expect(await screen.findByText(/The list of exporters could not be loaded/)).toBeVisible();
    down = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("option", { name: EXPORTER.name })).toBeInTheDocument();
  });

  it("says that only hashes go on Cardano", () => {
    stubApi({ "GET /v1/organisations": ORGANISATIONS });
    renderApp(<IssueForm />);
    expect(
      screen.getByText(
        "Only salted hashes of the bill number and of the PDF go on Cardano. The fields below stay off-chain.",
      ),
    ).toBeVisible();
  });
});
