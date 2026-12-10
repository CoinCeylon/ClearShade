import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TxProgress, type TxProgressProps, type TxStatus } from "../src/index.js";

const HASH = `ab${"01".repeat(31)}`;

const base: TxProgressProps = {
  label: "Issue title",
  chain: "cardano",
  status: "built",
  txUrlTemplate: "https://explorer.example/transaction/{hash}",
};

const show = (props: Partial<TxProgressProps> = {}) => render(<TxProgress {...base} {...props} />);

/** What the stepper says about each step, in order. A step may hold a list of its own (the signers). */
const steps = (label = "Issue title") =>
  Array.from(screen.getByRole("list", { name: `${label}: progress` }).children).map(
    (item) => item.querySelector("p")?.textContent,
  );

afterEach(() => {
  vi.useRealTimers();
});

describe("TxProgress", () => {
  it.each<[TxStatus, string[], string]>([
    [
      "built",
      ["Built: Done", "Signed: In progress", "Submitted: Not started", "Confirmed: Not started"],
      "Issue title: the transaction is built and is being signed.",
    ],
    [
      "signed",
      ["Built: Done", "Signed: Done", "Submitted: In progress", "Confirmed: Not started"],
      "Issue title: the transaction is signed and is being sent to Cardano.",
    ],
    [
      "submitted",
      ["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: In progress"],
      "Issue title: sent to Cardano. Waiting for blocks to confirm it.",
    ],
    [
      "confirmed",
      ["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: Done"],
      "Issue title: confirmed on Cardano.",
    ],
  ])("shows a %s transaction in steps and in words", (status, expected, words) => {
    show({ status });
    expect(steps()).toEqual(expected);
    expect(screen.getByRole("status")).toHaveTextContent(words);
  });

  it("announces each change politely, in one place", () => {
    const view = show({ status: "built" });
    const line = screen.getByRole("status");
    expect(line).toHaveAttribute("aria-live", "polite");

    view.rerender(<TxProgress {...base} status="confirmed" />);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByRole("status")).toHaveTextContent("Issue title: confirmed on Cardano.");
  });

  it("names the chain it is given", () => {
    show({ chain: "midnight", status: "confirmed", txHash: HASH });
    expect(screen.getByRole("status")).toHaveTextContent("Issue title: confirmed on Midnight.");
    expect(screen.getByRole("link", { name: "View the transaction on the Midnight explorer" })).toBeVisible();
  });

  it("counts confirming blocks", () => {
    show({ status: "submitted", confirmations: { have: 1, need: 3 } });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Issue title: sent to Cardano. 1 of 3 blocks have confirmed it.",
    );
    expect(
      within(screen.getByRole("list", { name: "Issue title: progress" })).getByText("1 of 3 blocks"),
    ).toBeVisible();
  });

  it("lists who has signed until the transaction is sent", () => {
    const signatures = [
      { role: "Holder", done: true },
      { role: "Fee sponsor", done: false },
    ];
    const view = show({ status: "built", signatures });
    expect(screen.getByText("Holder: signed")).toBeVisible();
    expect(screen.getByText("Fee sponsor: waiting")).toBeVisible();

    view.rerender(<TxProgress {...base} status="submitted" signatures={signatures} />);
    expect(screen.queryByText("Holder: signed")).toBeNull();
  });

  describe("the explorer link", () => {
    it("is absent until there is a hash", () => {
      show({ status: "built" });
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("appears as soon as there is a hash, and opens that transaction in a new tab", () => {
      show({ status: "built", txHash: HASH });
      const link = screen.getByRole("link", { name: "View the transaction on the Cardano explorer" });
      expect(link).toHaveAttribute("href", `https://explorer.example/transaction/${HASH}`);
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(link).toHaveAttribute("target", "_blank");
    });

    it("is absent for a hash that is not a hash", () => {
      show({ status: "submitted", txHash: "../../evil" });
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("is absent for a transaction that was never recorded", () => {
      show({ status: "failed", txHash: HASH });
      expect(screen.queryByRole("link")).toBeNull();
    });
  });

  describe("a transaction the node refused", () => {
    const refused = {
      status: "failed" as const,
      label: "Transfer",
      txHash: HASH,
      signatures: [
        { role: "Holder", done: true },
        { role: "Fee sponsor", done: true },
      ],
      error: {
        message: "The title is pledged, so the title contract refused the transfer.",
        nodeMessage: 'ScriptFailure (PlutusFailure "transfer: title is pledged")',
      },
    };

    it("shows the node's words unchanged, under a heading that says who refused", () => {
      show(refused);
      expect(screen.getByText("Rejected by the Cardano node")).toBeVisible();
      const words = screen.getByLabelText("What the Cardano node said");
      expect(words.tagName).toBe("PRE");
      expect(words.textContent).toBe('ScriptFailure (PlutusFailure "transfer: title is pledged")');
      expect(screen.getByText("Nothing was recorded on-chain.")).toBeVisible();
      expect(
        screen.getByText("The title is pledged, so the title contract refused the transfer."),
      ).toBeVisible();
    });

    it("marks the step where it stopped, in words and not by colour alone", () => {
      show(refused);
      expect(steps("Transfer")).toEqual([
        "Built: Done",
        "Signed: Done",
        "Submitted: Failed",
        "Confirmed: Not started",
      ]);
      expect(screen.getByRole("status")).toHaveTextContent(
        "Transfer: rejected by the Cardano node. Nothing was recorded on-chain.",
      );
    });

    it("names Midnight when that is the chain", () => {
      show({ ...refused, chain: "midnight" });
      expect(screen.getByText("Rejected by the Midnight node")).toBeVisible();
    });
  });

  it("shows a failure without a node message as its own text", () => {
    show({ status: "failed", error: { message: "The fee sponsor could not sign." } });
    expect(screen.getByText("The fee sponsor could not sign.")).toBeVisible();
    expect(screen.queryByText(/Rejected by/)).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Issue title: the transaction failed. Nothing was recorded on-chain.",
    );
  });

  it("marks the signing step when a signature never came", () => {
    show({
      status: "expired",
      signatures: [
        { role: "Holder", done: true },
        { role: "Lender", done: false },
      ],
    });
    expect(steps()).toEqual([
      "Built: Done",
      "Signed: Failed",
      "Submitted: Not started",
      "Confirmed: Not started",
    ]);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Issue title: the transaction ran out of time before it was sent. Nothing was recorded on-chain.",
    );
  });

  it("marks the sending step when a fully signed transaction ran out of time", () => {
    show({ status: "expired", signatures: [{ role: "Holder", done: true }] });
    expect(steps()).toEqual(["Built: Done", "Signed: Done", "Submitted: Failed", "Confirmed: Not started"]);
  });

  it("marks the confirming step when a sent transaction was dropped", () => {
    show({ status: "failed", confirmations: { have: 1, need: 3 } });
    expect(steps()).toEqual(["Built: Done", "Signed: Done", "Submitted: Done", "Confirmed: Failed"]);
  });

  describe("the time left to send", () => {
    const start = Date.parse("2026-12-09T10:00:00.000Z");
    const validTo = "2026-12-09T10:10:00.000Z";

    it("counts down while the transaction is not sent, outside the announcement", () => {
      vi.useFakeTimers({ now: start });
      show({ status: "built", validTo });
      expect(screen.getByText("It has to be sent within 10 min 0 s.")).toBeVisible();

      act(() => void vi.advanceTimersByTime(25_000));
      expect(screen.getByText("It has to be sent within 9 min 35 s.")).toBeVisible();
      expect(screen.getByRole("status")).not.toHaveTextContent("within");

      act(() => void vi.advanceTimersByTime(9 * 60_000));
      expect(screen.getByText("It has to be sent within 35 s.")).toBeVisible();
    });

    it("says when the time has run out", () => {
      vi.useFakeTimers({ now: start + 11 * 60_000 });
      show({ status: "signed", validTo });
      expect(screen.getByText("The time to send this transaction has run out.")).toBeVisible();
    });

    it("stops once the transaction is sent", () => {
      vi.useFakeTimers({ now: start });
      const view = show({ status: "signed", validTo });
      expect(screen.getByText(/It has to be sent within/)).toBeVisible();

      view.rerender(<TxProgress {...base} status="submitted" validTo={validTo} />);
      expect(screen.queryByText(/It has to be sent within/)).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("leaves no timer behind when it is removed from the page", () => {
      vi.useFakeTimers({ now: start });
      const view = show({ status: "built", validTo });
      expect(vi.getTimerCount()).toBe(1);
      view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
