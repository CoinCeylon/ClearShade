import { defineConfig } from "vitest/config";

// `pnpm --filter @clearshade/midnight test:integration`: the tests that need the local Midnight
// network (`pnpm infra:up`), the prover keys and a few minutes. `pnpm test` never runs them.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.itest.ts"],
    testTimeout: 20 * 60_000,
    hookTimeout: 20 * 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
