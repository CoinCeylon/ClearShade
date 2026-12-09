import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadedAsWalletPage, RELOADED_AT, WalletPagesGate } from "@/app/(portal)/importer/wallet-pages-gate";

/*
 * The importer's pages load themselves once when they were reached without a page load, so that
 * they run under the policy that allows the wallet library's WebAssembly (lib/csp.ts).
 */

const NOW = Date.parse("2026-12-09T10:00:00Z");
const STUCK = "The wallet pages could not be opened";
const WAITING = "Opening the wallet pages";

/** Makes the browser say the document in this tab was loaded from `url`. */
function loadedFrom(url: string | undefined) {
  vi.spyOn(performance, "getEntriesByType").mockImplementation((type: string) =>
    type === "navigation" && url !== undefined ? [{ name: url } as PerformanceEntry] : [],
  );
}

function show(reload = vi.fn()) {
  const view = render(
    <WalletPagesGate reload={reload}>
      <p>the wallet page</p>
    </WalletPagesGate>,
  );
  return { reload, ...view };
}

function pass(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

const noStorage = () => {
  throw new DOMException("denied", "SecurityError");
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("loadedAsWalletPage", () => {
  it.each([
    ["http://localhost:3000/importer", true],
    ["http://localhost:3000/importer/offers", true],
    ["http://localhost:3000/importer?x=1", true],
    ["http://localhost:3000/sign-in", false],
    ["http://localhost:3000/", false],
    ["http://localhost:3000/exporter", false],
    ["http://localhost:3000/importers", false],
    ["http://localhost:3000/sign-in?next=/importer", false],
    ["not an address", false],
    [undefined, false],
  ])("a document loaded from %s: %s", (url, expected) => {
    loadedFrom(url);
    expect(loadedAsWalletPage()).toBe(expected);
  });
});

describe("the gate in front of the importer's pages", () => {
  it("shows the page when the document was loaded from an importer address", () => {
    loadedFrom("http://localhost:3000/importer");
    const { reload } = show();

    expect(screen.getByText("the wallet page")).toBeVisible();
    pass(60_000);
    expect(reload).not.toHaveBeenCalled();
    expect({ ...window.sessionStorage }).toEqual({});
  });

  it("loads the page once when it was reached from another page, and shows nothing of it meanwhile", () => {
    loadedFrom("http://localhost:3000/sign-in");
    const { reload } = show();

    expect(screen.getByText(WAITING)).toBeVisible();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("the wallet page")).toBeNull();
    // What is kept is the time of the reload and nothing else.
    expect({ ...window.sessionStorage }).toEqual({ [RELOADED_AT]: String(NOW) });
    // It does not ask again by itself.
    pass(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads once, not twice, when React runs its effects twice", () => {
    loadedFrom("http://localhost:3000/sign-in");
    const reload = vi.fn();
    render(
      <StrictMode>
        <WalletPagesGate reload={reload}>
          <p>the wallet page</p>
        </WalletPagesGate>
      </StrictMode>,
    );

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText(WAITING)).toBeVisible();
    expect(screen.queryByText(STUCK)).toBeNull();
  });

  it("a whole visit: the reload helps, and a later arrival from another page reloads again", () => {
    // Signed in on /sign-in and moved here: the gate asks for a page load.
    loadedFrom("http://localhost:3000/sign-in");
    const first = show();
    expect(first.reload).toHaveBeenCalledTimes(1);
    first.unmount();

    // The page comes back loaded as an importer page: it shows, and the reload is forgotten.
    pass(300);
    loadedFrom("http://localhost:3000/importer");
    const second = show();
    expect(screen.getByText("the wallet page")).toBeVisible();
    expect({ ...window.sessionStorage }).toEqual({});
    second.unmount();

    // Seconds later the user opens another page by a page load, and comes back from there.
    // That is a first arrival again, not a reload that did not help.
    pass(3000);
    loadedFrom("http://localhost:3000/exporter");
    const third = show();
    expect(third.reload).toHaveBeenCalledTimes(1);
    expect(screen.getByText(WAITING)).toBeVisible();
    expect(screen.queryByText(STUCK)).toBeNull();
  });
});

describe("when the reload did not help", () => {
  it("stops and says so when the page before this one reloaded a moment ago; the user can still reload", () => {
    loadedFrom("http://localhost:3000/sign-in");
    window.sessionStorage.setItem(RELOADED_AT, String(NOW - 2000));
    const { reload } = show();

    expect(screen.getByRole("alert")).toHaveTextContent(STUCK);
    expect(screen.queryByText("the wallet page")).toBeNull();
    pass(60_000);
    expect(reload).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    [14_999, 0],
    [15_000, 1],
  ])("a reload %i ms ago: reloads %i more times", (ago, reloads) => {
    loadedFrom("http://localhost:3000/sign-in");
    window.sessionStorage.setItem(RELOADED_AT, String(NOW - ago));
    expect(show().reload).toHaveBeenCalledTimes(reloads);
  });

  it.each(["", "soon", "0", "NaN"])("treats a stored value of '%s' as no reload", (stored) => {
    loadedFrom("http://localhost:3000/sign-in");
    window.sessionStorage.setItem(RELOADED_AT, stored);
    expect(show().reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads by itself when the browser gives no storage: it could not tell a first reload from a loop", () => {
    loadedFrom("http://localhost:3000/sign-in");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(noStorage);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(noStorage);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(noStorage);
    const { reload } = show();

    expect(screen.getByRole("alert")).toHaveTextContent(STUCK);
    pass(60_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("still shows the page without storage when it was loaded as an importer page", () => {
    loadedFrom("http://localhost:3000/importer/titles");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(noStorage);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(noStorage);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(noStorage);
    const { reload } = show();

    expect(screen.getByText("the wallet page")).toBeVisible();
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload by itself when it cannot read the time of an earlier reload", () => {
    loadedFrom("http://localhost:3000/sign-in");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(noStorage);
    const { reload } = show();

    expect(screen.getByRole("alert")).toHaveTextContent(STUCK);
    expect(reload).not.toHaveBeenCalled();
    expect({ ...window.sessionStorage }).toEqual({});
  });

  it("does not reload by itself when it cannot keep the time of the reload: the next page would reload again", () => {
    loadedFrom("http://localhost:3000/sign-in");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(noStorage);
    const { reload } = show();

    expect(screen.getByRole("alert")).toHaveTextContent(STUCK);
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
