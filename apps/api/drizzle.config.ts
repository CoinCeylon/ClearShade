/*
 * drizzle-kit: `pnpm --filter @clearshade/api db:generate` writes a new SQL migration into
 * ./drizzle from the difference between src/db/schema.ts and the last snapshot. Generating needs
 * no database. `db:studio` connects as the owner role.
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_MIGRATION_URL ?? "" },
});
