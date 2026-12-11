/*
 * The API's configuration: read from the environment once, checked with zod, and never read again.
 *
 * A missing or wrong value stops start-up. The error names the variables and says what each one
 * must be, in words fixed here. It never carries a value, because a value may be a secret.
 *
 * Later issues add their variables to `Env` (session secret, custody master key, checker key), and
 * to `.env.example`: a test checks that every key here is listed there.
 */
import { z } from "zod";

/** Koios's mainnet hosts. This project runs on test networks only. */
const MAINNET_KOIOS_HOSTS = new Set(["api.koios.rest", "koios.rest"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const httpUrl = z.url({ protocol: /^https?$/ });

/**
 * A Koios test network: https (plain http only to this machine), no credentials, query or
 * fragment, and not a mainnet host.
 */
function isTestKoios(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) return false;
  if (url.username || url.password || url.search || url.hash) return false;
  return !MAINNET_KOIOS_HOSTS.has(url.hostname);
}

/** At least 32 bytes, written as base64 or base64url. Returns the bytes, or undefined if it is not that. */
function secretBytes(value: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, value.includes("-") || value.includes("_") ? "base64url" : "base64");
  return bytes.length >= 32 ? bytes : undefined;
}

/** Exactly 32 bytes, written as base64 or base64url. */
function custodyKeyBytes(value: string): Buffer | undefined {
  const bytes = secretBytes(value);
  return bytes?.length === 32 ? bytes : undefined;
}

const Variables = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  API_HOST: z.string().min(1).default("127.0.0.1"),
  // 0 lets the system choose a free port, for tests.
  API_PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  // Kept as an origin (scheme, host, port), which is what a browser sends in the Origin header.
  WEB_ORIGIN: httpUrl.transform((value) => new URL(value).origin),
  // Cardano Preprod is read through Koios (DESIGN §15.1). Test networks only.
  KOIOS_URL: httpUrl
    .default("https://preprod.koios.rest/api/v1")
    .refine(isTestKoios)
    .transform((value) => value.replace(/\/+$/, "")),
  // Optional: a Koios token only raises the request limits.
  KOIOS_API_TOKEN: z.string().min(1).optional(),
  PROOF_SERVER_URL: httpUrl.transform((value) => value.replace(/\/+$/, "")),
  MIDNIGHT_INDEXER_URL: httpUrl,
  // Not z.coerce.boolean(): it turns the string "false" into true.
  DEMO_MODE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  // Keys the CSRF tokens (#15). Kept as bytes, so it cannot be printed by accident as text.
  SESSION_SECRET: z
    .string()
    .refine((value) => secretBytes(value) !== undefined)
    .transform((value) => secretBytes(value) ?? Buffer.alloc(0)),
  // Wraps the data keys of the custody module (#16): exactly 32 bytes, a stand-in for a cloud KMS.
  // Optional here: the API starts without it, and nothing can be signed or seeded until it is set.
  CUSTODY_MASTER_KEY: z
    .string()
    .refine((value) => custodyKeyBytes(value) !== undefined)
    .transform((value) => custodyKeyBytes(value) ?? Buffer.alloc(0))
    .optional(),
  CUSTODY_MASTER_KEY_VERSION: z.coerce.number().int().min(1).max(1_000_000).default(1),
  // Where uploaded trade documents are kept, sealed (#41). A relative path is taken from the
  // repository root, so that the API and the check worker mean the same folder.
  DOCUMENT_STORE_DIR: z.string().min(1).max(1024).default(".data/documents"),
  // Seals stored documents: exactly 32 bytes. Optional, like the custody key: the API starts without
  // it and refuses uploads until it is set. It must be a key of its own, not the custody master key.
  DOCUMENT_ENCRYPTION_KEY: z
    .string()
    .refine((value) => custodyKeyBytes(value) !== undefined)
    .transform((value) => custodyKeyBytes(value) ?? Buffer.alloc(0))
    .optional(),
  DOCUMENT_ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).max(1_000_000).default(1),
  // The fee sponsor's key file (#32): the path only. The file is read once at start and its
  // content never leaves the signer. Optional: without it no transaction is built or signed.
  FEE_SPONSOR_SKEY_FILE: z.string().min(1).max(1024).optional(),
  // How long a Mode A release (ConfirmRelease) stays valid while the banks sign it (#43). At most
  // 120: custody signs no release that outlives its two-hour intent, and that limit is not a setting.
  RELEASE_WINDOW_MINUTES: z.coerce.number().int().min(5).max(120).default(120),
  // The AI checker's Ed25519 PUBLIC key, served at GET /v1/checker-key for display (#42). The secret
  // half is the worker's alone: the API has no variable for it.
  CHECKER_PUBLIC_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  // Whether the session cookie is sent over HTTPS only. On by default.
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
});

/** The whole environment: each variable, then the rules that involve more than one. */
export const Env = Variables.superRefine((env, context) => {
  // Plain http is for a developer's machine only.
  if (env.NODE_ENV === "production" && !env.COOKIE_SECURE)
    context.addIssue({ code: "custom", path: ["COOKIE_SECURE"], message: "must be true in production" });
  // One key, one purpose: the key that seals documents is never the one that wraps custody keys.
  if (
    env.DOCUMENT_ENCRYPTION_KEY !== undefined &&
    env.CUSTODY_MASTER_KEY !== undefined &&
    env.DOCUMENT_ENCRYPTION_KEY.equals(env.CUSTODY_MASTER_KEY)
  )
    context.addIssue({
      code: "custom",
      path: ["DOCUMENT_ENCRYPTION_KEY"],
      message: "must not be the custody master key",
    });
});

/** The names of every variable the API reads. */
export const CONFIG_KEYS = Object.keys(Variables.shape);

export type Config = z.infer<typeof Env>;
export type ConfigKey = keyof Config;

/** What each variable must be. Fixed text: nothing from the environment is ever put in a message. */
const EXPECTED: Record<ConfigKey, string> = {
  NODE_ENV: "development, test or production",
  API_HOST: "a host name or IP address",
  API_PORT: "a port number from 0 to 65535",
  LOG_LEVEL: "fatal, error, warn, info, debug or trace",
  DATABASE_URL: "a postgres:// URL",
  WEB_ORIGIN: "an http or https URL",
  KOIOS_URL: "an https URL of a Koios test network (never mainnet), with no credentials or query",
  KOIOS_API_TOKEN: "a Koios token, or left out",
  PROOF_SERVER_URL: "an http or https URL",
  MIDNIGHT_INDEXER_URL: "an http or https URL",
  DEMO_MODE: "true or false",
  SESSION_SECRET: "at least 32 random bytes in base64 (openssl rand -base64 32)",
  COOKIE_SECURE: "true or false, and true when NODE_ENV is production",
  CUSTODY_MASTER_KEY: "exactly 32 random bytes in base64 (openssl rand -base64 32), or left out",
  CUSTODY_MASTER_KEY_VERSION: "a whole number from 1",
  RELEASE_WINDOW_MINUTES: "a whole number of minutes from 5 to 120",
  DOCUMENT_STORE_DIR: "a folder path",
  DOCUMENT_ENCRYPTION_KEY:
    "exactly 32 random bytes in base64 (openssl rand -base64 32), not the custody master key, or left out",
  DOCUMENT_ENCRYPTION_KEY_VERSION: "a whole number from 1",
  FEE_SPONSOR_SKEY_FILE: "the path of the fee sponsor's key file, or left out",
  CHECKER_PUBLIC_KEY: "the checker's Ed25519 public key as 64 lower-case hexadecimal characters, or left out",
};

/**
 * The custody master key and its version, read from the environment by the scripts that need them
 * (the seed). Undefined when the key is not set. Throws `ConfigError`, naming the variable and
 * never its value, when it is set and wrong.
 */
export function readCustodyMasterKey(
  env: Record<string, string | undefined> = process.env,
): { key: Buffer; version: number } | undefined {
  const picked = Variables.pick({ CUSTODY_MASTER_KEY: true, CUSTODY_MASTER_KEY_VERSION: true }).safeParse(
    Object.fromEntries(
      (["CUSTODY_MASTER_KEY", "CUSTODY_MASTER_KEY_VERSION"] as const)
        .map((name) => [name, env[name]] as const)
        .filter(([, value]) => value !== undefined && value !== ""),
    ),
  );
  if (!picked.success)
    throw new ConfigError(
      [],
      [...new Set(picked.error.issues.map((issue) => String(issue.path[0] ?? "")))].sort(),
    );
  const { CUSTODY_MASTER_KEY: key, CUSTODY_MASTER_KEY_VERSION: version } = picked.data;
  return key === undefined ? undefined : { key, version };
}

/** Thrown by `loadConfig`. Holds variable names only. */
export class ConfigError extends Error {
  readonly missing: readonly string[];
  readonly invalid: readonly string[];

  constructor(missing: string[], invalid: string[]) {
    const lines = [
      "Invalid configuration. The API did not start.",
      ...missing.map((name) => `  ${name}: missing. Expected ${expectedFor(name)}.`),
      ...invalid.map((name) => `  ${name}: not valid. Expected ${expectedFor(name)}.`),
      "See .env.example for every variable.",
    ];
    super(lines.join("\n"));
    this.name = "ConfigError";
    this.missing = missing;
    this.invalid = invalid;
  }
}

function expectedFor(name: string): string {
  return name in EXPECTED ? EXPECTED[name as ConfigKey] : "a valid value";
}

/**
 * Reads and checks the configuration. Throws `ConfigError` if anything is missing or wrong.
 * A variable set to the empty string counts as not set, as in `.env.example` (`KOIOS_API_TOKEN=`).
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const present = Object.fromEntries(
    Object.keys(Variables.shape)
      .map((name) => [name, env[name]] as const)
      .filter(([, value]) => value !== undefined && value !== ""),
  );
  const parsed = Env.safeParse(present);
  if (parsed.success) return Object.freeze(parsed.data);

  const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? "")))];
  const missing = names.filter((name) => !(name in present)).sort();
  const invalid = names.filter((name) => name in present).sort();
  throw new ConfigError(missing, invalid);
}
