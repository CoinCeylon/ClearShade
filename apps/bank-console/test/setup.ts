import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach, vi } from "vitest";

import { setCsrfToken } from "../src/api/client";

// The first test of a file also pays for loading the app's modules; see apps/web/test/setup.ts.
configure({ asyncUtilTimeout: 8000 });

afterEach(() => {
  vi.unstubAllGlobals();
  setCsrfToken(undefined);
  // The tests of the build script and of the stand-in node run without a page.
  if (typeof document === "undefined") return;
  cleanup();
  delete document.documentElement.dataset.theme;
  document.title = "";
});

// jsdom has no layout engine. Radix positions tooltips with this, so give it a stand-in.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= ResizeObserverStub;
