import { defineConfig } from "@playwright/test";

/*
 * Playwright runs for ClearShade (#62). They are started by hand with `pnpm e2e:smoke`, never on a
 * push: a run against the test networks takes minutes and spends test funds.
 */
export default defineConfig({
  testDir: "tests",
  globalSetup: "./global-setup.ts",
  // One at a time and in order: the steps of a demo run build on each other.
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // A step that waits for a block needs minutes. A check of what is on the screen does not.
  timeout: 5 * 60_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: "http://localhost:3000",
    // Kept only when a test fails, so a passing run leaves nothing behind to search for secrets.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
});
