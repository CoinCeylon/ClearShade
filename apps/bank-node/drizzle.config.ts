import { defineConfig } from "drizzle-kit";

// `pnpm --filter @clearshade/bank-node db:generate` writes a migration from src/db/schema.ts
// into drizzle/. It reads no database: migrations are applied by `db:migrate` at deploy time.
export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
});
