import { defineConfig } from "vitest/config";

/*
 * The opt-in chain flows (`pnpm --filter @clearshade/cardano test:devnet` and `test:preprod`).
 * They submit real transactions with funded test keys, so `vitest run` and CI never include them:
 * their files are named *.itest.ts, which only this configuration looks for.
 */
export default defineConfig({
  test: {
    include: ["integration/**/*.itest.ts"],
    fileParallelism: false,
  },
});
