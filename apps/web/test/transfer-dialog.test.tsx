import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { ExporterTitle } from "@/app/(portal)/exporter/titles/[id]/title-detail";
import { transferBlock } from "@/app/(portal)/exporter/titles/[id]/transfer-dialog";

import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";
import {
  EXPORTER,
  exporterSession,
  HOLDER_KEY,
  IMPORTER,
  NEW_HOLDER_KEY,
  OTHER_EXPORTER,
  TITLE_ID,
  titleDetail,
  transaction,
} from "./title-fixtures";

const holder = { organisationId: EXPORTER.id, name: EXPORTER.name, keyHash: HOLDER_KEY };
const ORGANISATIONS = [EXPORTER, OTHER_EXPORTER, IMPORTER];
const TRANSFER = `POST /v1/titles/${TITLE_ID}/transfer`;

type Routes = Parameters<typeof stubApi>[0];

function page(title: Record<string, unknown> = {}, session: Record<string, unknown> = {}, more: Routes = {}) {
  return stubApi({
    "GET /v1/auth/session": json(200, exporterSession(session)),
    [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder, ...title })),
    "GET /v1/financing-requests": json(200, { items: [] }),
    "GET /v1/organisations": json(200, ORGANISATIONS),
    // What else the title's page reads: its documents, checks, sales and activity.
    [`GET /v1/titles/${TITLE_ID}/documents`]: json(200, { items: [] }),
    "GET /v1/checks": json(200, { items: [] }),
    "GET /v1/listings": json(200, { items: [] }),
    "GET /v1/events": json(200, { items: [] }),
    ...more,
  });
}

/** Opens the page and the transfer dialog. */
async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  renderApp(<ExporterTitle id={TITLE_ID} />);
  const button = await screen.findByRole("button", { name: "Transfer" });
  await waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  const dialog = await screen.findByRole("dialog", { name: "Transfer this title" });
  // The organisations arrive after the dialog opens.
  await within(dialog).findByRole("option", { name: IMPORTER.name });
  return within(dialog);
}

const sentTo = (calls: ReturnType<typeof stubApi>["calls"]) =>
  calls
    .filter((call) => call.key === TRANSFER)
    .map((call) => ({
      body: JSON.parse(call.init!.body as string) as unknown,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));

describe("transferBlock", () => {
  const free = { status: "active", pledged: false, listed: false } as const;
  const holding = { isHolder: true, demoMode: false, inProgress: false };

  it("lets the holder transfer an active title", () => {
    expect(transferBlock(free, holding)).toBeNull();
  });

  it.each([
    ["is not the holder", free, { ...holding, isHolder: false }, /does not hold/],
    ["the title is being issued", { ...free, status: "issuing" }, holding, /still being issued/],
    ["the title is retired", { ...free, status: "retired" }, holding, /retired/],
    ["a transaction is in progress", free, { ...holding, inProgress: true }, /in progress/],
    ["a surrender is requested", { ...free, status: "surrender_requested" }, holding, /surrender/],
    ["the title is listed", { ...free, status: "listed", listed: true }, holding, /Cancel the listing/],
    ["the title is pledged", { ...free, status: "pledged", pledged: true }, holding, /is pledged/],
  ] as const)("gives the reason when the organisation %s", (_, title, context, reason) => {
    expect(transferBlock(title, context)).toMatch(reason);
  });

  it("offers the transfer of a pledged title in demo mode only", () => {
    const pledged = { ...free, status: "pledged", pledged: true } as const;
    expect(transferBlock(pledged, { ...holding, demoMode: true })).toBeNull();
    expect(transferBlock(pledged, { ...holding, demoMode: false })).not.toBeNull();
    // A listed title stays blocked in demo mode: only the pledge refusal is shown live.
    expect(transferBlock({ ...pledged, listed: true }, { ...holding, demoMode: true })).not.toBeNull();
  });
});

describe("the transfer dialog", () => {
  it("offers every organisation except the one that holds the title", async () => {
    const user = userEvent.setup();
    page();
    const dialog = await openDialog(user);

    const options = within(dialog.getByLabelText("New holder"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(options).toEqual([
      "Choose…",
      OTHER_EXPORTER.name,
      IMPORTER.name,
      "A key hash that is not on this list",
    ]);
    expect(await seriousViolations(document.body)).toEqual([]);
  });

  it("takes the focus when it opens, and gives it back to the button when it is cancelled", async () => {
    const user = userEvent.setup();
    page();
    const dialog = await openDialog(user);
    expect(dialog.getByLabelText("New holder")).toHaveFocus();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Transfer" })).toHaveFocus());
  });

  it("asks who receives the title before sending anything", async () => {
    const user = userEvent.setup();
    const { calls } = page();
    const dialog = await openDialog(user);

    await user.click(dialog.getByRole("button", { name: "Transfer the title" }));

    expect(dialog.getByText("Choose who receives the title")).toBeVisible();
    expect(dialog.getByLabelText("New holder")).toHaveFocus();
    expect(dialog.getByLabelText("New holder")).toHaveAttribute("aria-invalid", "true");
    expect(sentTo(calls)).toEqual([]);
  });

  it("sends an organisation by its ID, never by a key", async () => {
    const user = userEvent.setup();
    const { calls } = page({}, {}, { [TRANSFER]: json(202, { transactionId: "tx-9" }) });
    const dialog = await openDialog(user);

    await user.selectOptions(dialog.getByLabelText("New holder"), IMPORTER.name);
    // The summary names both sides before anything is sent.
    expect(dialog.getByText(EXPORTER.name)).toBeVisible();
    expect(dialog.getAllByText(IMPORTER.name)).toHaveLength(2);
    await user.click(dialog.getByRole("button", { name: "Transfer the title" }));

    await waitFor(() => expect(sentTo(calls)).toHaveLength(1));
    const [sent] = sentTo(calls);
    expect(sent!.body).toEqual({ newHolderOrganisationId: IMPORTER.id });
    expect(sent!.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  describe("a pasted key hash", () => {
    async function withKey(user: ReturnType<typeof userEvent.setup>, text: string) {
      const dialog = await openDialog(user);
      await user.selectOptions(dialog.getByLabelText("New holder"), "A key hash that is not on this list");
      const input = dialog.getByLabelText("Key hash of the new holder");
      if (text) await user.type(input, text);
      await user.click(dialog.getByRole("button", { name: "Transfer the title" }));
      return { dialog, input };
    }

    it.each([
      ["nothing", ""],
      ["too few characters", "abc123"],
      ["55 characters", NEW_HOLDER_KEY.slice(1)],
      ["57 characters", `${NEW_HOLDER_KEY}0`],
      ["a character that is not hexadecimal", `g${NEW_HOLDER_KEY.slice(1)}`],
      ["a 32-byte hash, such as a title ID", TITLE_ID],
    ])("refuses %s", async (_, text) => {
      const user = userEvent.setup();
      const { calls } = page();
      const { dialog, input } = await withKey(user, text);

      expect(
        dialog.getByText("Enter the key hash as 56 hexadecimal characters (0 to 9 and a to f)"),
      ).toBeVisible();
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(sentTo(calls)).toEqual([]);
    });

    it("refuses the key that already holds the title", async () => {
      const user = userEvent.setup();
      const { calls } = page();
      const { dialog } = await withKey(user, HOLDER_KEY);

      expect(dialog.getByText("This key already holds the title. Enter the new holder’s key.")).toBeVisible();
      expect(sentTo(calls)).toEqual([]);
    });

    it("refuses the holder's key in capital letters too", async () => {
      const user = userEvent.setup();
      const { calls } = page();
      const { dialog } = await withKey(user, HOLDER_KEY.toUpperCase());

      expect(dialog.getByText(/This key already holds the title/)).toBeVisible();
      expect(sentTo(calls)).toEqual([]);
    });

    it("sends a valid key in lower case, without the spaces around it", async () => {
      const user = userEvent.setup();
      const { calls } = page({}, {}, { [TRANSFER]: json(202, { transactionId: "tx-9" }) });
      await withKey(user, `  ${NEW_HOLDER_KEY.toUpperCase()} `);

      await waitFor(() => expect(sentTo(calls)).toHaveLength(1));
      expect(sentTo(calls)[0]!.body).toEqual({ newHolder: NEW_HOLDER_KEY });
    });
  });

  it("keeps one idempotency key across retries, and takes a new one for a new recipient", async () => {
    const user = userEvent.setup();
    let attempts = 0;
    const { calls } = page(
      {},
      {},
      {
        [TRANSFER]: () =>
          ++attempts < 3 ? problem(503, "sponsor-pool-exhausted") : json(202, { transactionId: "tx-9" }),
      },
    );
    const dialog = await openDialog(user);

    await user.selectOptions(dialog.getByLabelText("New holder"), IMPORTER.name);
    await user.click(dialog.getByRole("button", { name: "Transfer the title" }));
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("The title was not transferred.");
    expect(alert).toHaveTextContent("Sending again will not transfer it twice.");

    // The same recipient again: the same key, so the API cannot transfer twice.
    await user.click(dialog.getByRole("button", { name: "Transfer the title again" }));
    await waitFor(() => expect(sentTo(calls)).toHaveLength(2));

    // Another recipient is another transfer.
    await user.selectOptions(dialog.getByLabelText("New holder"), OTHER_EXPORTER.name);
    await user.click(await dialog.findByRole("button", { name: "Transfer the title again" }));
    await waitFor(() => expect(sentTo(calls)).toHaveLength(3));

    const keys = sentTo(calls).map((sent) => sent.key);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("sends once when the button is pressed twice", async () => {
    const user = userEvent.setup();
    const { calls } = page({}, {}, { [TRANSFER]: json(202, { transactionId: "tx-9" }) });
    const dialog = await openDialog(user);

    await user.selectOptions(dialog.getByLabelText("New holder"), IMPORTER.name);
    await user.dblClick(dialog.getByRole("button", { name: "Transfer the title" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sentTo(calls)).toHaveLength(1);
  });

  it("follows the transfer on the page once the API has accepted it", async () => {
    const user = userEvent.setup();
    page(
      {},
      {},
      {
        [TRANSFER]: json(202, { transactionId: "tx-9" }),
        "GET /v1/transactions/tx-9": json(
          200,
          transaction("submitted", { id: "tx-9", purpose: "transfer", confirmations: { have: 1, need: 3 } }),
        ),
      },
    );
    const dialog = await openDialog(user);
    await user.selectOptions(dialog.getByLabelText("New holder"), IMPORTER.name);
    await user.click(dialog.getByRole("button", { name: "Transfer the title" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const heading = await screen.findByRole("heading", { name: "Transaction progress" });
    // The transfer button is switched off now, so the focus goes to where the progress is shown.
    await waitFor(() => expect(heading).toHaveFocus());
    expect(
      await screen.findByText("Transfer: sent to Cardano. 1 of 3 blocks have confirmed it."),
    ).toBeVisible();
  });
});

describe("transferring a pledged title", () => {
  const pledged = { status: "pledged", pledged: true };

  it("is switched off outside demo mode, and says why", async () => {
    page(pledged, { demoMode: false });
    renderApp(<ExporterTitle id={TITLE_ID} />);

    const button = await screen.findByRole("button", { name: "Transfer" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(
      "This title is pledged. The title contract rejects a transfer while a lender holds the pledge.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("warns in demo mode, sends it anyway, and shows the Cardano node's refusal as it came", async () => {
    const user = userEvent.setup();
    const nodeMessage =
      'ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure "Trace: a pledged title cannot be transferred"))';
    const { calls } = page(
      pledged,
      { demoMode: true },
      {
        [TRANSFER]: json(202, { transactionId: "tx-9" }),
        "GET /v1/transactions/tx-9": json(
          200,
          transaction("failed", {
            id: "tx-9",
            purpose: "transfer",
            requiredSigners: [
              { role: "holder", signed: true },
              { role: "fee sponsor", signed: true },
            ],
            error: {
              title: "The Cardano node rejected the transaction.",
              detail: "The title is pledged, so the title contract refused the transfer.",
              nodeMessage,
            },
          }),
        ),
      },
    );
    const dialog = await openDialog(user);

    expect(dialog.getByText("This title is pledged.")).toBeVisible();
    expect(dialog.getByText(/The title contract will\s+reject a transfer\./)).toBeVisible();
    expect(dialog.getByText(/Demo mode: you can send it anyway/)).toBeVisible();

    await user.selectOptions(dialog.getByLabelText("New holder"), OTHER_EXPORTER.name);
    const send = dialog.getByRole("button", { name: "Transfer the title" });
    expect(send).toBeEnabled();
    await user.click(send);
    await waitFor(() => expect(sentTo(calls)).toHaveLength(1));

    expect(await screen.findByText("Rejected by the Cardano node")).toBeVisible();
    expect(screen.getByLabelText("What the Cardano node said").textContent).toBe(nodeMessage);
    expect(screen.getByText("Nothing was recorded on-chain.")).toBeVisible();
    // The title is still pledged, and no lender is named anywhere on the page.
    expect(screen.getAllByText("Pledged").length).toBeGreaterThan(0);
    expect(document.body).not.toHaveTextContent(/Bank [A-Z]/);
  });
});

describe("the exporter's title page", () => {
  it("shows the status and pledge as public, and the bank that was asked as off-chain", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, exporterSession()),
      [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ holder, status: "pledged", pledged: true })),
      "GET /v1/financing-requests": json(200, {
        items: [
          {
            id: "fr-1",
            titleId: TITLE_ID,
            blNumber: "SOLU2612040017",
            bank: { id: "bank-a", name: "Bank A", city: "Colombo" },
            status: "pledged",
            createdAt: "2026-12-04T11:00:00.000Z",
          },
          {
            id: "fr-2",
            titleId: `72${"00".repeat(31)}`,
            blNumber: "SOLU2611300042",
            bank: { id: "bank-b", name: "Bank B", city: "Colombo" },
            status: "declined",
            createdAt: "2026-12-01T11:00:00.000Z",
          },
        ],
      }),
    });
    const { container } = renderApp(<ExporterTitle id={TITLE_ID} />);

    const onChain = within(await screen.findByRole("region", { name: "On Cardano" }));
    expect(onChain.getByText("Public on Cardano")).toBeVisible();
    expect(onChain.getAllByText("Pledged").length).toBeGreaterThan(0);
    expect(await onChain.findByText("Your organisation")).toBeVisible();
    expect(onChain.getByText("SOLU")).toBeVisible();
    // The pledge on Cardano never names a lender.
    expect(onChain.queryByText(/Bank/)).toBeNull();
    expect(onChain.getByRole("link", { name: "Check on Cardano" })).toHaveAttribute(
      "href",
      `/verify/${TITLE_ID}`,
    );

    const financing = within(screen.getByRole("region", { name: "Financing requests" }));
    expect(financing.getByText("Off-chain")).toBeVisible();
    expect(await financing.findByText("You asked Bank A (Colombo) for financing")).toBeVisible();
    expect(financing.getByText("Financed: title pledged")).toBeVisible();
    // A request about another title is not shown here.
    expect(financing.queryByText(/Bank B/)).toBeNull();

    expect(screen.getByText(/The platform last read this title from Cardano at/)).toBeVisible();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("shows a transaction that is already in progress at the top, and holds the transfer back", async () => {
    page(
      { pendingTransactionId: "tx-5" },
      {},
      { "GET /v1/transactions/tx-5": json(200, transaction("signed", { id: "tx-5", purpose: "transfer" })) },
    );
    renderApp(<ExporterTitle id={TITLE_ID} />);

    expect(
      await screen.findByText("Transfer: the transaction is signed and is being sent to Cardano."),
    ).toBeVisible();
    const button = await screen.findByRole("button", { name: "Transfer" });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Another transaction for this title is in progress.");
  });

  it("says when the organisation no longer holds the title", async () => {
    page({ holder: { organisationId: IMPORTER.id, name: IMPORTER.name } });
    renderApp(<ExporterTitle id={TITLE_ID} />);

    expect(await screen.findByText("Your organisation no longer holds this title.")).toBeVisible();
    const button = await screen.findByRole("button", { name: "Transfer" });
    expect(button).toHaveAccessibleDescription("Your organisation does not hold this title.");
    expect(button).toBeDisabled();
  });

  it("says there is no such title for an unknown ID", async () => {
    stubApi({
      "GET /v1/auth/session": json(200, exporterSession()),
      [`GET /v1/titles/${TITLE_ID}`]: problem(404, "not-found"),
    });
    renderApp(<ExporterTitle id={TITLE_ID} />);

    expect(await screen.findByRole("heading", { name: "No such title" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to titles" })).toHaveAttribute("href", "/exporter/titles");
  });
});
