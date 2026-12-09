import { existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";

/** The repository root. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Reads the repository's .env, if there is one. Values already in the environment win. */
export function loadEnv(): void {
  const file = resolve(ROOT, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

/** Test networks only: Cardano Preprod, or the local Yaci devnet. */
export const NETWORKS = ["preprod", "devnet"] as const;
export type Network = (typeof NETWORKS)[number];

export function parseNetwork(value: string | undefined): Network {
  const network = value ?? "preprod";
  if (!(NETWORKS as readonly string[]).includes(network))
    throw new Error(`--network must be one of ${NETWORKS.join(", ")} (test networks only), not "${network}"`);
  return network as Network;
}

/** Command-line options. A bare `--` (pnpm passes one through) is ignored. */
export function cliOptions<T extends NonNullable<ParseArgsConfig["options"]>>(options: T) {
  return parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options,
    strict: true,
    allowPositionals: false,
  }).values;
}

/** Writes a file so that a reader sees the old content or the new, never half of it. */
export function writeFileAtomic(path: string, content: string): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

/** Runs a script's main function and turns an error into a message and exit code 1. */
export function run(main: () => Promise<void>): void {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? `\n${error.message}` : error);
    process.exitCode = 1;
  });
}
