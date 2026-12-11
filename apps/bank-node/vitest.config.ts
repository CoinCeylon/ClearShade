import { defineConfig } from "vitest/config";

// Seven of these test files each make their own PostgreSQL database, and several hash with
// argon2id. Run side by side with every other file on a small machine they starve each other.
// Four files at a time keeps each test well inside its time limit; no limit is changed.
export default defineConfig({ test: { maxWorkers: 4 } });
