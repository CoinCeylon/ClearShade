import { defineConfig } from "vitest/config";

// The fast tests, which need no browser. `tests/` (plural) holds the Playwright specs.
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
