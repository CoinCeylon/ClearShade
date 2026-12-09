import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { PrivacyLabel, TooltipProvider, type PrivacyKind } from "../src/index.js";

const CASES: [PrivacyKind, string, RegExp][] = [
  ["public-cardano", "Public on Cardano", /anyone can read this/i],
  ["private-bank", "Private to your bank", /only in your bank node/i],
  ["off-chain", "Off-chain", /held by clearshade/i],
];

function renderLabel(kind: PrivacyKind) {
  return render(
    <TooltipProvider delayDuration={0}>
      <PrivacyLabel kind={kind} />
    </TooltipProvider>,
  );
}

describe("PrivacyLabel", () => {
  it.each(CASES)("%s shows its meaning as text with an icon, not as colour alone", (kind, text) => {
    const { container } = renderLabel(kind);
    const label = screen.getByText(text);
    expect(label).toBeVisible();
    // The icon is decoration: the words carry the meaning, so the icon is hidden from screen readers.
    const icon = container.querySelector("svg");
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute("aria-hidden", "true");
  });

  it.each(CASES)("%s opens its explanation from the keyboard", async (kind, text, hint) => {
    renderLabel(kind);
    await userEvent.tab();
    expect(screen.getByText(text).closest("[tabindex]")).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(hint);
  });

  it("gives the three kinds three different names", () => {
    expect(new Set(CASES.map(([, text]) => text)).size).toBe(3);
  });
});
