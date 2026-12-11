/* Small helpers shared by the database scripts (migrate.ts, seed.ts). */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { z } from "zod";

/** Whether the module at `moduleUrl` is the script Node was started with. */
export function isMain(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(script);
  } catch {
    return false;
  }
}

const PostgresUrl = z.url({ protocol: /^postgres(?:ql)?$/ });

/** A script's configuration is wrong. The message names the variable and never holds a value. */
export class ScriptConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptConfigError";
  }
}

/** Reads a postgres:// URL from the environment, or stops with the variable's name. */
export function requireDatabaseUrl(
  name: "DATABASE_URL" | "DATABASE_MIGRATION_URL",
  env: Record<string, string | undefined> = process.env,
): string {
  const value = env[name];
  if (value === undefined || value === "")
    throw new ScriptConfigError(`${name} is not set. See .env.example.`);
  if (!PostgresUrl.safeParse(value).success)
    throw new ScriptConfigError(`${name} is not a postgres:// URL. See .env.example.`);
  return value;
}

/**
 * The PostgreSQL error code behind a failed query (`28P01` wrong password, `42501` no permission,
 * `ECONNREFUSED` nothing listening), or undefined. A code is safe to print; a database error's
 * message can quote a row, so it is not.
 */
export function databaseErrorCode(error: unknown): string | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code !== "") return code;
    current = current.cause;
  }
  return undefined;
}
