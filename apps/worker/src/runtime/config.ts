/*
 * The worker's configuration, read once from the environment and checked before anything starts
 * (issue #33, step 1). A value that is missing or wrong stops the worker with the variable's name
 * and what it should be; the value itself is never printed.
 */
import { z } from "zod";

import { LOG_LEVELS } from "./logger.js";

const MAINNET_KOIOS_HOSTS = new Set(["api.koios.rest", "koios.rest"]);

const wholeNumber = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const postgresUrl = z
  .string()
  .refine((value) => /^postgres(ql)?:\/\//.test(value) && URL.canParse(value), "a postgres:// URL");

const Environment = z.object({
  DATABASE_URL: postgresUrl,
  /**
   * The AI check's own connection, as the role `clearshade_worker`. Left out: this worker runs no AI
   * checks. The check's other settings (its keys, the model) are read where the check is put together.
   */
  WORKER_DATABASE_URL: postgresUrl.optional(),
  /** Test networks only. There is no mainnet value. */
  CARDANO_NETWORK: z.enum(["preprod"]).default("preprod"),
  KOIOS_URL: z
    .string()
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.username === "" &&
        url.password === "" &&
        url.search === "" &&
        !MAINNET_KOIOS_HOSTS.has(url.hostname)
      );
    }, "an https URL of a Koios test network (never mainnet), with no credentials or query")
    .default("https://preprod.koios.rest/api/v1"),
  KOIOS_API_TOKEN: z.string().min(1).optional(),
  CONFIRMATION_DEPTH: wholeNumber(1, 100).default(3),
  POLL_SECONDS: wholeNumber(5, 3600).default(20),
  ROLLBACK_WINDOW_BLOCKS: wholeNumber(1, 2160).default(20),
  WORKER_HEALTH_PORT: wholeNumber(1, 65_535).default(4100),
  WORKER_HEALTH_HOST: z.string().min(1).max(255).default("127.0.0.1"),
  LOG_LEVEL: z.enum(LOG_LEVELS).default("info"),
  /**
   * The same key the API uses to seal webhook secrets. Left out: this worker does not deliver
   * webhooks, and the event feed is unchanged.
   */
  CUSTODY_MASTER_KEY: z
    .string()
    .refine((value) => masterKeyBytes(value) !== undefined, "exactly 32 bytes, written as base64")
    .transform((value) => masterKeyBytes(value) ?? Buffer.alloc(0))
    .optional(),
  DEMO_MODE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

/** Exactly 32 bytes, written as base64 or base64url. The value is never put in an error. */
function masterKeyBytes(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, value.includes("-") || value.includes("_") ? "base64url" : "base64");
  return bytes.length === 32 ? bytes : undefined;
}

export type WorkerConfig = {
  databaseUrl: string;
  /** Undefined: no AI checks are run by this worker. */
  checkDatabaseUrl: string | undefined;
  network: "preprod";
  koiosUrl: string;
  koiosApiToken: string | undefined;
  confirmationDepth: number;
  pollSeconds: number;
  rollbackWindowBlocks: number;
  healthPort: number;
  healthHost: string;
  logLevel: z.infer<typeof Environment>["LOG_LEVEL"];
  /** Undefined: webhook deliveries are left in the outbox. */
  custodyMasterKey: Buffer | undefined;
  /** Allows delivery to http://localhost, the same rule the API uses when registering. */
  demoMode: boolean;
};

export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(readonly problems: { variable: string; expected: string }[]) {
    super(
      [
        "The worker's configuration is not valid:",
        ...problems.map((problem) => `  ${problem.variable}: expected ${problem.expected}`),
      ].join("\n"),
    );
  }
}

/** Reads the configuration. An empty variable counts as not set, as in `.env.example`. */
export function loadConfig(env: Record<string, string | undefined>): WorkerConfig {
  const given = Object.fromEntries(
    Object.keys(Environment.shape)
      .map((name) => [name, env[name]] as const)
      .filter(([, value]) => value !== undefined && value !== ""),
  );
  const parsed = Environment.safeParse(given);
  if (!parsed.success)
    throw new ConfigError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? "the environment"),
        // zod's message says what was expected and never repeats the value given.
        expected: issue.code === "invalid_type" ? "a value (it is not set)" : issue.message,
      })),
    );
  const value = parsed.data;
  return {
    databaseUrl: value.DATABASE_URL,
    checkDatabaseUrl: value.WORKER_DATABASE_URL,
    network: value.CARDANO_NETWORK,
    koiosUrl: value.KOIOS_URL,
    koiosApiToken: value.KOIOS_API_TOKEN,
    confirmationDepth: value.CONFIRMATION_DEPTH,
    pollSeconds: value.POLL_SECONDS,
    rollbackWindowBlocks: value.ROLLBACK_WINDOW_BLOCKS,
    healthPort: value.WORKER_HEALTH_PORT,
    healthHost: value.WORKER_HEALTH_HOST,
    logLevel: value.LOG_LEVEL,
    custodyMasterKey: value.CUSTODY_MASTER_KEY,
    demoMode: value.DEMO_MODE,
  };
}
