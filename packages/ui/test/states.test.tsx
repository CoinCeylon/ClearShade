import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { EmptyState, ErrorState, LoadingState, Stepper } from "../src/index.js";

describe("LoadingState", () => {
  it("announces what is loading", () => {
    render(<LoadingState label="Loading your titles" />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading your titles");
  });

  it("draws the visual it is given in place of the default ship", () => {
    render(<LoadingState label="Loading" visual={<span data-testid="scene" />} />);
    expect(screen.getByTestId("scene")).toBeInTheDocument();
  });
});

describe("EmptyState", () => {
  it("shows a title, an explanation and the action that fills the list", () => {
    render(
      <EmptyState title="No titles yet" action={<button type="button">Issue a title</button>}>
        Titles you issue appear here.
      </EmptyState>,
    );
    expect(screen.getByRole("heading", { name: "No titles yet" })).toBeVisible();
    expect(screen.getByText("Titles you issue appear here.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Issue a title" })).toBeVisible();
  });
});

describe("ErrorState", () => {
  it("is announced as an alert and shows the request ID to quote", () => {
    render(
      <ErrorState title="Could not load titles" message="Try again shortly." requestId="req-12345678" />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could not load titles");
    expect(alert).toHaveTextContent("Request ID: req-12345678");
  });

  it("offers a retry only when the caller says a retry is safe", async () => {
    const onRetry = vi.fn();
    const { rerender } = render(<ErrorState title="Failed" message="Nothing was changed." />);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    rerender(<ErrorState title="Failed" message="Nothing was changed." onRetry={onRetry} />);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe("Stepper", () => {
  it("marks the current step for assistive technology", () => {
    render(
      <Stepper
        label="Transaction progress"
        steps={[
          { id: "built", label: "Built", status: "done" },
          { id: "signed", label: "Signed", status: "current" },
          { id: "submitted", label: "Submitted", status: "upcoming" },
        ]}
      />,
    );
    const steps = screen.getAllByRole("listitem");
    expect(steps).toHaveLength(3);
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    expect(steps[0]).not.toHaveAttribute("aria-current");
  });
});
