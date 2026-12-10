import { defineConfig } from "vitest/config";

// Lets `pnpm vitest` run every package's tests from the root or an editor.
// Turbo still runs `test` per package.
export default defineConfig({
  test: {
    projects: ["apps/*", "packages/*", "simulators/*", "contracts/midnight", "scripts", "e2e"],
  },
});
