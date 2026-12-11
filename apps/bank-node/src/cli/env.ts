/*
 * How the node's commands (db:migrate, keys:init, seed) find a bank's settings.
 *
 *   pnpm --filter @clearshade/bank-node seed --bank a
 *
 * reads apps/bank-node/.env.bank-a, with the caller's own environment on top. Without `--bank`
 * the environment alone is used, as under `node --env-file=...`.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

/** apps/bank-node, from src/cli or dist/cli. */
export const APP_DIR = fileURLToPath(new URL("../..", import.meta.url));

const BANKS = ["a", "b", "c"] as const;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** The value after `--name`, or undefined. */
export function option(argv: readonly string[], name: string): string | undefined {
  const at = argv.indexOf(`--${name}`);
  if (at === -1) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} needs a value`);
  return value;
}

/** The environment a command runs with: the bank's file (when `--bank` is given) under `env`. */
export function bankEnv(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  appDir: string = APP_DIR,
): Record<string, string | undefined> {
  const bank = option(argv, "bank");
  if (bank === undefined) return env;
  if (!(BANKS as readonly string[]).includes(bank)) throw new UsageError("--bank is a, b or c");
  const file = resolve(appDir, `.env.bank-${bank}`);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new UsageError(
      `${file} does not exist. Copy apps/bank-node/.env.example to it and fill it in for bank ${bank}.`,
    );
  }
  return { ...parseEnv(text), ...env };
}

/**
 * What may be printed about an unexpected failure: its code (a database error has one) or its
 * class name. Never its message, which can hold a connection string.
 */
export function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return error instanceof Error ? error.name : "error";
}

/** Runs a command's main function; a failure prints one line and exits 1. */
export function run(main: () => Promise<void>, describe: (error: unknown) => string): void {
  main().catch((error: unknown) => {
    process.stderr.write(`${describe(error)}\n`);
    process.exitCode = 1;
  });
}
