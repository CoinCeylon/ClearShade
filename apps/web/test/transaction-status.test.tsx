import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TransactionStatus } from "@/components/transaction-status";
import { TX_POLL_MS } from "@/lib/hooks/use-transaction";

import { json, problem, renderApp, stubApi } from "./helpers";
import { transaction, TX_HASH } from "./title-fixtures";

const PATH = "GET /v1/transactions/tx-1";

/** What the stepper says about each step, in order. */
const steps = (label = "Issue title") =>
  within(screen.getByRole("list", { name: `${label}: progress` }))
    .getAllByRole("listitem")
    .map((item) => item.querySelector("p")?.textContent);

afterEach(() => {
  vi.useRealTimers();
});

describe("transaction progress", () => {
  it.each([
    ["built", ["Built: Done", "Signed: In progress", "Submitted: Not started", "Confirmed: Not started"]],
    ["signed", ["Built: Done", "Signed: Done", "Submitted: In progress", "Confirmed: Not started"]],
    ["submitted", ["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: In progress"]],
    ["confirmed", ["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: Done"]],
  ])("shows a %s transaction", async (status, expected) => {
    stubApi({ [PATH]: json(200, transaction(status)) });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    await screen.findByRole("list");
    expect(steps()).toEqual(expected);
  });

  it("counts confirming blocks", async () => {
    stubApi({ [PATH]: json(200, transaction("submitted", { confirmations: { have: 1, need: 3 } })) });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    expect(
      await screen.findByText("Issue title: sent to Cardano. 1 of 3 blocks have confirmed it."),
    ).toBeVisible();
    expect(steps()[3]).toBe("Confirmed: In progress");
    expect(within(screen.getByRole("list")).getByText("1 of 3 blocks")).toBeVisible();
  });

  it("links to the explorer as soon as there is a hash, and not before", async () => {
    stubApi({ [PATH]: json(200, transaction("built", { txHash: undefined })) });
    const first = renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    await screen.findByRole("list");
    expect(screen.queryByRole("link")).toBeNull();
    first.unmount();

    stubApi({ [PATH]: json(200, transaction("built")) });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    const link = await screen.findByRole("link", { name: "View the transaction on a block explorer" });
    expect(link).toHaveAttribute("href", `https://preprod.cardanoscan.io/transaction/${TX_HASH}`);
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("shows the node's own words when it refuses a transaction", async () => {
    stubApi({
      [PATH]: json(
        200,
        transaction("failed", {
          error: {
            title: "The network refused the transaction.",
            nodeMessage: "ScriptFailure: title is pledged",
          },
        }),
      ),
    });
    renderApp(<TransactionStatus transactionId="tx-1" label="Transfer" />);

    expect(
      await screen.findByText("Transfer: the transaction failed. Nothing was recorded on Cardano."),
    ).toBeVisible();
    expect(screen.getByText("The network refused the transaction.")).toBeVisible();
    expect(screen.getByText("Rejected by the Cardano node:")).toBeVisible();
    expect(screen.getByText("ScriptFailure: title is pledged")).toBeVisible();
    expect(steps("Transfer")).toEqual([
      "Built: Done",
      "Signed: Done",
      "Submitted: Failed",
      "Confirmed: Not started",
    ]);
  });

  it("says an expired transaction recorded nothing", async () => {
    stubApi({ [PATH]: json(200, transaction("expired", { txHash: undefined })) });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    expect(await screen.findByText(/ran out of time before it was sent/)).toBeVisible();
    expect(steps()).toEqual([
      "Built: Done",
      "Signed: Failed",
      "Submitted: Not started",
      "Confirmed: Not started",
    ]);
  });

  it("announces progress politely", async () => {
    stubApi({ [PATH]: json(200, transaction("signed")) });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    const line = await screen.findByText(
      "Issue title: the transaction is signed and is being sent to Cardano.",
    );
    expect(line).toHaveAttribute("role", "status");
  });

  it("explains when progress cannot be read", async () => {
    stubApi({ [PATH]: problem(404, "not-found") });
    renderApp(<TransactionStatus transactionId="tx-1" label="Issue title" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The progress of this transaction could not be read.",
    );
  });

  it("keeps asking while the transaction moves, and stops once it is final", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answers = ["built", "submitted", "confirmed"];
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
    expect(await screen.findByText("Issue title: confirmed on Cardano.")).toBeVisible();

    await act(() => vi.advanceTimersByTimeAsync(TX_POLL_MS * 5));
    expect(asked).toBe(3);
  });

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
});
