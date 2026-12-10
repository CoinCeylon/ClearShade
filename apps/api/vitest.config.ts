import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // A dozen test files each make a database of their own, migrate it and hash passwords with
    // argon2id. Run side by side on every core, they slow one another down for no gain: four at a
    // time finishes sooner. (This limits how many files run at once. It changes no time limit.)
    maxWorkers: 4,
  },
});
