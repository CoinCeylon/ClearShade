import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import Home from "@/app/page";

import { renderApp, seriousViolations } from "./helpers";

describe("home page", () => {
  it("says what ClearShade does and offers both ways in", () => {
    renderApp(<Home />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/pledged only once/i);
    const main = screen.getByRole("main");
    expect(within(main).getByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
    expect(within(main).getByRole("link", { name: "Verify a title" })).toHaveAttribute("href", "/verify");
  });

  it("names the three steps in order", () => {
    renderApp(<Home />);
    const headings = screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(headings.slice(-3)).toEqual(["Issue", "Finance", "Sell and settle"]);
  });

  it("says where on the voyage each step happens", () => {
    renderApp(<Home />);
    const steps = within(screen.getByRole("region", { name: /three steps/i })).getAllByRole("listitem");
    expect(steps.map((step) => step.querySelector("p")?.textContent)).toEqual([
      "At the port of loading",
      "While the cargo is at sea",
      "At the port of discharge",
    ]);
  });

  it("keeps its pictures out of the way of screen readers", () => {
    renderApp(<Home />);
    // The ship and the floating cards are decoration: no image is announced, and no example
    // figure is read out as if it were live data.
    expect(screen.queryByRole("img")).toBeNull();
    const samples = screen.getAllByText(/BL-2026-0412/);
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples) expect(sample.closest("[aria-hidden]")).not.toBeNull();
  });

  it("names the two chains and says the cards are illustrations", () => {
    renderApp(<Home />);
    const footer = screen.getByRole("contentinfo");
    expect(footer).toHaveTextContent(/Cardano/);
    expect(footer).toHaveTextContent(/Midnight/);
    expect(footer).toHaveTextContent(/illustrations/i);
  });

  it("has no serious accessibility problems", async () => {
    const { container } = renderApp(<Home />);
    expect(await seriousViolations(container)).toEqual([]);
  });
});
