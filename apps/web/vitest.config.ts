import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    environment: "jsdom",
    // Five seconds is not enough for the slowest tests when typecheck, lint and build of every
    // package run beside them (`pnpm turbo run typecheck lint test build`). A passing test is not
    // slowed by this; only a failing one takes longer to say so.
    testTimeout: 30_000,
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.{ts,tsx}"],
  },
});
