import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, vi } from "vitest";

// `findBy…` and `waitFor` give up after one second by default. The first test of a file also pays for
// loading the page's modules, and that has taken longer than a second when lint, typecheck and build
// run beside the tests. Waiting longer changes nothing for a test that passes.
configure({ asyncUtilTimeout: 8000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// jsdom has no layout engine. Radix positions tooltips and menus with this, so give it a stand-in.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= ResizeObserverStub;
