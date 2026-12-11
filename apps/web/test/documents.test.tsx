import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TitleDocuments } from "@/app/(portal)/exporter/titles/[id]/documents/documents";

import { ALL_DOCUMENTS, CHECK_ID, sampleFile, sha256Hex, storedDocument } from "./check-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import { exporterSession, HOLDER_KEY, EXPORTER, titleDetail, TITLE_ID } from "./title-fixtures";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
beforeEach(() => router.push.mockClear());

type Routes = Parameters<typeof stubApi>[0];

const DOCUMENTS = `/v1/titles/${TITLE_ID}/documents`;
const CHECKS = `POST /v1/titles/${TITLE_ID}/checks`;
const holder = { organisationId: EXPORTER.id, name: EXPORTER.name, keyHash: HOLDER_KEY };

function page(stored: unknown[] | (() => unknown[]), more: Routes = {}) {
  return stubApi({
    "GET /v1/auth/session": json(200, exporterSession()),
    [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder })),
    [`GET ${DOCUMENTS}`]: () => json(200, { items: typeof stored === "function" ? stored() : stored }),
    "GET /v1/checks": json(200, { items: [] }),
    ...more,
  });
}

const slot = (name: string) => within(screen.getByRole("listitem", { name }));
const uploads = (calls: ReturnType<typeof stubApi>["calls"]) =>
  calls.filter((call) => call.key === `POST ${DOCUMENTS}`);

async function open() {
  const rendered = renderApp(<TitleDocuments id={TITLE_ID} />);
  await screen.findByRole("listitem", { name: "Commercial invoice" });
  // The session decides whether the upload is offered.
  await screen.findByLabelText(/the invoice$/);
  return rendered;
}

describe("the documents of a title", () => {
  it("shows four empty slots, says they are off-chain, and holds the check back", async () => {
    page([]);
    const { container } = await open();

    for (const name of ["Commercial invoice", "Packing list", "Bill of lading", "Letter of credit terms"])
      expect(slot(name).getByText("Not uploaded yet.")).toBeVisible();
    expect(screen.getByLabelText("Upload the invoice")).toBeVisible();
    expect(screen.getByText("Stored encrypted, shared only with the parties to this trade.")).toBeVisible();

    const run = screen.getByRole("button", { name: "Run check" });
    expect(run).toBeDisabled();
    expect(run).toHaveAccessibleDescription(
      "Upload all four documents to run the check. Still missing: invoice, packing list, bill of lading, LC terms.",
    );
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("refuses a file that is not a PDF, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = page([]);
    await open();

    const notPdf = new File(["PK\u0003\u0004 a spreadsheet"], "invoice.pdf", { type: "application/pdf" });
    await user.upload(screen.getByLabelText("Upload the invoice"), notPdf);

    expect(
      await slot("Commercial invoice").findByText("This file is not a PDF. Only PDF files can be uploaded."),
    ).toBeVisible();
    expect(screen.getByLabelText("Upload the invoice")).toBeInvalid();
    expect(uploads(calls)).toHaveLength(0);
  });

  it("refuses a PDF larger than 10 MB, and sends nothing", async () => {
    const user = userEvent.setup();
    const { calls } = page([]);
    await open();

    const big = new File(["%PDF-1.7\n", new Uint8Array(10 * 1024 * 1024)], "big.pdf", {
      type: "application/pdf",
    });
    await user.upload(screen.getByLabelText("Upload the invoice"), big);

    expect(
      await slot("Commercial invoice").findByText("This file is larger than 10 MB. Upload a smaller PDF."),
    ).toBeVisible();
    expect(uploads(calls)).toHaveLength(0);
  });

  it("uploads a PDF with its type and one idempotency key, and shows the hash worked out locally", async () => {
    const user = userEvent.setup();
    const file = sampleFile("invoice");
    const sha256 = sha256Hex(new Uint8Array(await file.arrayBuffer()));
    let stored: unknown[] = [];
    const { calls, fetchStub } = page(() => stored, {
      [`POST ${DOCUMENTS}`]: () => {
        stored = [storedDocument("invoice")];
        return json(201, { documentId: "doc-1", sha256 });
      },
    });
    await open();

    await user.upload(screen.getByLabelText("Upload the invoice"), file);

    const invoice = slot("Commercial invoice");
    // The same value `sha256sum` gives for the file.
    expect(await invoice.findByText(sha256)).toBeVisible();
    expect(invoice.getByText("invoice.pdf")).toBeVisible();
    expect(screen.getByLabelText("Replace the invoice")).toBeVisible();
    expect(invoice.queryByText(/stored a different file/)).toBeNull();

    const sent = uploads(calls);
    expect(sent).toHaveLength(1);
    const uploadedFile = sent[0]!.init!.body;
    expect(uploadedFile).toBeInstanceOf(File);
    expect((uploadedFile as File).name).toBe("invoice.pdf");
    expect(new Headers(sent[0]!.init!.headers).get("content-type")).toBe("application/pdf");
    expect(new Headers(sent[0]!.init!.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    const posted = fetchStub.mock.calls.find((call) => call[1]?.body instanceof File);
    const target = posted?.[0];
    if (typeof target !== "string") throw new Error("the upload was not sent to a URL");
    const postedUrl = new URL(target, "http://localhost");
    expect(postedUrl.searchParams.get("type")).toBe("invoice");
    expect(postedUrl.searchParams.get("filename")).toBe("invoice.pdf");
  });

  it("says so when the platform stored a different file, and allows no check until it matches", async () => {
    const user = userEvent.setup();
    const file = sampleFile("lc-terms");
    const sha256 = sha256Hex(new Uint8Array(await file.arrayBuffer()));
    const other = `0f${"e1".repeat(31)}`;
    let answer = other;
    const { calls } = page(ALL_DOCUMENTS, {
      [`POST ${DOCUMENTS}`]: () => json(201, { documentId: "doc-4", sha256: answer }),
      [CHECKS]: json(202, { checkId: CHECK_ID }),
    });
    await open();
    const run = screen.getByRole("button", { name: "Run check" });
    await waitFor(() => expect(run).toBeEnabled());

    await user.upload(screen.getByLabelText("Replace the LC terms"), file);

    const terms = slot("Letter of credit terms");
    expect(await terms.findByText("The platform stored a different file.")).toBeVisible();
    // Both hashes are shown, so the difference can be seen.
    expect(terms.getByText(/^Your file:/)).toHaveTextContent(sha256);
    expect(terms.getByText(/^Stored:/)).toHaveTextContent(other);
    expect(run).toBeDisabled();
    expect(run).toHaveAccessibleDescription(
      "Upload the LC terms again: the platform did not store the file you chose.",
    );
    await user.click(run);
    expect(calls.filter((call) => call.key === CHECKS)).toHaveLength(0);

    // Uploading again, with the platform now storing what was chosen, frees the check.
    answer = sha256;
    await user.upload(screen.getByLabelText("Replace the LC terms"), file);
    await waitFor(() => expect(run).toBeEnabled());
    expect(terms.queryByText(/stored a different file/)).toBeNull();
  });

  it("offers a retry after a failed upload, with the same idempotency key", async () => {
    const user = userEvent.setup();
    const file = sampleFile("packing-list");
    const sha256 = sha256Hex(new Uint8Array(await file.arrayBuffer()));
    let healthy = false;
    const { calls } = page([], {
      [`POST ${DOCUMENTS}`]: () =>
        healthy ? json(201, { documentId: "doc-2", sha256 }) : problem(503, "service-unavailable"),
    });
    await open();

    await user.upload(screen.getByLabelText("Upload the packing list"), file);
    const list = slot("Packing list");
    expect(await list.findByText(/packing-list\.pdf was not uploaded\./)).toBeVisible();

    healthy = true;
    await user.click(list.getByRole("button", { name: "Retry the upload of the packing list" }));
    await waitFor(() => expect(list.queryByText(/was not uploaded/)).toBeNull());

    const keys = uploads(calls).map((call) => new Headers(call.init!.headers).get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("starts the check once all four are stored, and goes to its report", async () => {
    const user = userEvent.setup();
    const { calls } = page(ALL_DOCUMENTS, { [CHECKS]: json(202, { checkId: CHECK_ID }) });
    await open();

    const run = screen.getByRole("button", { name: "Run check" });
    await waitFor(() => expect(run).toBeEnabled());
    await user.click(run);

    await waitFor(() =>
      expect(router.push).toHaveBeenCalledWith(`/exporter/titles/${TITLE_ID}/checks/${CHECK_ID}`),
    );
    const started = calls.filter((call) => call.key === CHECKS);
    expect(started).toHaveLength(1);
    expect(new Headers(started[0]!.init!.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps one idempotency key when starting the check is tried again", async () => {
    const user = userEvent.setup();
    let healthy = false;
    const { calls } = page(ALL_DOCUMENTS, {
      [CHECKS]: () => (healthy ? json(202, { checkId: CHECK_ID }) : problem(503, "service-unavailable")),
    });
    await open();

    const run = screen.getByRole("button", { name: "Run check" });
    await waitFor(() => expect(run).toBeEnabled());
    await user.click(run);
    expect(await screen.findByRole("alert")).toHaveTextContent("The check was not started.");

    healthy = true;
    await user.click(run);
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    const keys = calls
      .filter((call) => call.key === CHECKS)
      .map((call) => new Headers(call.init!.headers).get("idempotency-key"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it("offers no upload to an organisation that does not hold the title", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, exporterSession()),
      [`GET /v1/titles/${TITLE_ID}`]: json(
        200,
        titleDetail({
          holder: { organisationId: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" },
        }),
      ),
      [`GET ${DOCUMENTS}`]: json(200, { items: ALL_DOCUMENTS }),
      "GET /v1/checks": json(200, { items: [] }),
    });
    renderApp(<TitleDocuments id={TITLE_ID} />);

    await screen.findByRole("listitem", { name: "Commercial invoice" });
    const run = screen.getByRole("button", { name: "Run check" });
    await waitFor(() =>
      expect(run).toHaveAccessibleDescription(
        "Only the holder of the title can run a check on its documents.",
      ),
    );
    expect(run).toBeDisabled();
    expect(screen.queryByLabelText(/the invoice$/)).toBeNull();
  });
});
