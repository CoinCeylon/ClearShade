import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { makeQueryClient } from "@/app/providers";
import { TransactionStatus } from "@/components/transaction-status";
import { TransactionSchema } from "@/lib/api/transactions";
import { progressOf, TX_POLL_MS } from "@/lib/hooks/use-transaction";

import { json, problem, renderApp, stubApi } from "./helpers";
import { transaction, TX_HASH } from "./title-fixtures";

/*
 * The platform's side of transaction progress: asking, stopping, and turning the API's answer into
 * the props of the shared `TxProgress`. How each state is drawn is tested in packages/ui.
 */

const PATH = "GET /v1/transactions/tx-1";

/** What the stepper says about each step, in order. A step may hold a list of its own (the signers). */
const steps = (label = "Issue title") =>
  Array.from(screen.getByRole("list", { name: `${label}: progress` }).children).map(
    (item) => item.querySelector("p")?.textContent,
  );

afterEach(() => {
  vi.useRealTimers();
});

describe("progressOf", () => {
  const parsed = (status: string, overrides: Record<string, unknown> = {}) =>
    TransactionSchema.parse(transaction(status, overrides));

  it("names the action from the transaction's purpose, unless a label is given", () => {
    expect(progressOf(parsed("built")).label).toBe("Issue title");
    expect(progressOf(parsed("built", { purpose: "transfer" })).label).toBe("Transfer");
    expect(progressOf(parsed("built", { purpose: "something-new" })).label).toBe("Transaction");
    expect(progressOf(parsed("built"), "Surrender").label).toBe("Surrender");
  });

  it("passes on the hash, the signers, the blocks and the deadline for a Cardano transaction", () => {
    const progress = progressOf(
      parsed("submitted", {
        requiredSigners: [
          { role: "holder", signed: true },
          { role: "fee sponsor", signed: false },
        ],
        confirmations: { have: 2, need: 3 },
        validTo: "2026-12-09T10:10:00.000Z",
      }),
    );
    expect(progress).toMatchObject({
      chain: "cardano",
      status: "submitted",
      txHash: TX_HASH,
      txUrlTemplate: "https://preprod.cardanoscan.io/transaction/{hash}",
      signatures: [
        { role: "Holder", done: true },
        { role: "Fee sponsor", done: false },
      ],
      confirmations: { have: 2, need: 3 },
      validTo: "2026-12-09T10:10:00.000Z",
    });
    expect(progress.error).toBeUndefined();
  });

  it("keeps the node's message apart from the platform's explanation", () => {
    const progress = progressOf(
      parsed("failed", {
        error: {
          title: "The Cardano node rejected the transaction.",
          detail: "The title is pledged.",
          nodeMessage: "ScriptFailure: a pledged title cannot be transferred",
        },
      }),
    );
    expect(progress.error).toEqual({
      message: "The Cardano node rejected the transaction. The title is pledged.",
      nodeMessage: "ScriptFailure: a pledged title cannot be transferred",
    });
  });
});

describe("following a transaction", () => {
  it("shows what the platform reports", async () => {
    stubApi({ [PATH]: json(200, transaction("submitted", { confirmations: { have: 1, need: 3 } })) });
    renderApp(<TransactionStatus transactionId="tx-1" />);

    expect(
      await screen.findByText("Issue title: sent to Cardano. 1 of 3 blocks have confirmed it."),
    ).toBeVisible();
    expect(steps()).toEqual(["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: In progress"]);
    const link = screen.getByRole("link", { name: "View the transaction on the Cardano explorer" });
    expect(link).toHaveAttribute("href", `https://preprod.cardanoscan.io/transaction/${TX_HASH}`);
  });

  it("shows the node's own words when it refuses a transaction", async () => {
    const nodeMessage = 'FailedUnexpectedly (PlutusFailure "Trace: a pledged title cannot be transferred")';
    stubApi({
      [PATH]: json(
        200,
        transaction("failed", {
          purpose: "transfer",
          requiredSigners: [
            { role: "holder", signed: true },
            { role: "fee sponsor", signed: true },
          ],
          error: { title: "The Cardano node rejected the transaction.", nodeMessage },
        }),
      ),
    });
    renderApp(<TransactionStatus transactionId="tx-1" />);

    expect(await screen.findByText("Rejected by the Cardano node")).toBeVisible();
    expect(screen.getByLabelText("What the Cardano node said").textContent).toBe(nodeMessage);
    expect(screen.getByText("Nothing was recorded on-chain.")).toBeVisible();
    expect(steps("Transfer")).toEqual([
      "Built: Done",
      "Signed: Done",
      "Submitted: Failed",
      "Confirmed: Not started",
    ]);
    // Nothing was recorded, so there is nothing to open on an explorer.
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says it is reading before the first answer", () => {
    stubApi({ [PATH]: () => json(200, transaction("built")) });
    renderApp(<TransactionStatus transactionId="tx-1" />);
    expect(screen.getByText("Reading the transaction’s progress").closest('[role="status"]')).not.toBeNull();
  });

  it("explains when progress cannot be read", async () => {
    stubApi({ [PATH]: problem(404, "not-found") });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The progress of this transaction could not be read.",
    );
  });

  it.each(["confirmed", "expired", "failed"])(
    "keeps asking while the transaction moves, and stops once it is %s",
    async (last) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const answers = ["built", "submitted", last];
      let asked = 0;
      stubApi({
        [PATH]: () => json(200, transaction(answers[Math.min(asked++, answers.length - 1)]!)),
      });
      renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);

      await waitFor(() => expect(asked).toBe(1));
      await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS));
      await waitFor(() => expect(asked).toBe(2));
      await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS));
      await waitFor(() => expect(asked).toBe(3));

      await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS * 5));
      expect(asked).toBe(3);
    },
  );

  it("stops asking when the page is left", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let asked = 0;
    stubApi({
      [PATH]: () => {
        asked++;
        return json(200, transaction("built"));
      },
    });
    const view = renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    await waitFor(() => expect(asked).toBe(1));

    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS * 5));
    expect(asked).toBe(1);
  });

  it.each([
    ["confirmed", "Issue title: confirmed on Cardano."],
    ["failed", "Issue title: the transaction failed. Nothing was recorded on-chain."],
    ["expired", /ran out of time before it was sent/],
  ])("reads the titles again once the transaction is %s, and not before", async (last, words) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = ["submitted", last];
    let asked = 0;
    stubApi({
      [PATH]: () => json(200, transaction(answers[Math.min(asked++, answers.length - 1)]!)),
    });
    const client = makeQueryClient();
    // Something cached about titles, and something that is not.
    client.setQueryData(["titles", "detail", "abc"], { id: "abc" });
    client.setQueryData(["session"], { role: "exporter" });
    render(
      <QueryClientProvider client={client}>
        <TransactionStatus transactionId="tx-1" />
      </QueryClientProvider>,
    );

    await screen.findByText(/sent to Cardano/);
    expect(client.getQueryState(["titles", "detail", "abc"])?.isInvalidated).toBe(false);

    await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS));
    await screen.findByText(words);
    await waitFor(() => expect(client.getQueryState(["titles", "detail", "abc"])?.isInvalidated).toBe(true));
    expect(client.getQueryState(["session"])?.isInvalidated).toBe(false);
  });
});
