/*
 * The bank node's configuration (#30, step 1): read from the environment once, checked with zod,
 * and never read again. Same rules as the platform API (#13): a missing or wrong value stops
 * start-up; the error names the variables and says what each must be, in words fixed here, and
 * never carries a value, because a value may be a secret.
 *
 * Secrets are never in the environment. The environment holds the folder and the file paths
 * they are read from (secrets.ts).
 *
 * Cardano is read through Koios (KOIOS_URL), as DESIGN §15.1 and the platform API do. Issue #30
 * still names a Blockfrost project ID, which the design replaced.
 */
import { midnightConfigFromEnv, type MidnightNetworkConfig } from "@clearshade/midnight";
import { z } from "zod";

import { consoleConfigFromEnv, type ConsoleConfig } from "./console-host.js";

export const BANK_IDS = ["bank-a", "bank-b", "bank-c"] as const;
export type BankId = (typeof BANK_IDS)[number];

/** Koios's mainnet hosts. This project runs on test networks only. */
const MAINNET_KOIOS_HOSTS = new Set(["api.koios.rest", "koios.rest"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const httpUrl = z.url({ protocol: /^https?$/ });
const trimmed = (value: string) => value.replace(/\/+$/, "");
const path = z.string().min(1);

/** A Koios test network: https (plain http only to this machine), no credentials, never mainnet. */
function isTestKoios(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) return false;
  if (url.username || url.password || url.search || url.hash) return false;
  return !MAINNET_KOIOS_HOSTS.has(url.hostname);
}

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

export const Env = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  BANK_ID: z.enum(BANK_IDS),
  HOST: z.string().min(1).default("127.0.0.1"),
  // 0 lets the system choose a free port, for tests.
  PORT: z.coerce.number().int().min(0).max(65535),
  DATABASE_URL: z.url({ protocol: /^postgres(?:ql)?$/ }),
  // The folder of this bank's secret files (.keys/<bank>/). See secrets.ts for the file names.
  SECRETS_DIR: path,
  PLATFORM_API_URL: httpUrl.transform(trimmed),
  PLATFORM_API_KEY_FILE: path,
  KOIOS_URL: httpUrl.default("https://preprod.koios.rest/api/v1").refine(isTestKoios).transform(trimmed),
  // Optional: a Koios token only raises the request limits.
  KOIOS_API_TOKEN: z.string().min(1).optional(),
  CARDANO_DEPLOYMENT: path,
  MIDNIGHT_DEPLOYMENT: path,
  MIDNIGHT_NETWORK_ID: z.enum(["undeployed", "preview"]),
  MIDNIGHT_NODE_URL: httpUrl.optional(),
  MIDNIGHT_INDEXER_URL: httpUrl.optional(),
  MIDNIGHT_INDEXER_WS_URL: z.url({ protocol: /^wss?$/ }).optional(),
  PROOF_SERVER_URL: httpUrl.optional(),
  // Extra proof-server hosts beside this machine, for a node in a container. Empty by default.
  PROOF_SERVER_ALLOWED_HOSTS: z.string().optional(),
  // DUST below this makes /readyz warn. In DUST, as `pnpm midnight:wallet` reads it.
  MIDNIGHT_MIN_DUST: z.coerce.number().min(0).default(60),
  PRIVATE_STATE_DIR: path,
  PRIVATE_STATE_PASSWORD_FILE: path,
  // Where the synced wallet state is kept between starts.
  WALLET_STATE_DIR: path,
  // The AI checker's Ed25519 public key: 32 bytes as hex.
  CHECKER_PUBLIC_KEY: z.string().regex(/^[0-9a-f]{64}$/),
  // Keys the stored hashes of session tokens: 32 bytes or more, base64. 43 characters of base64
  // are 258 bits, so the length of the text is the length check.
  SESSION_SECRET: z.string().regex(/^[A-Za-z0-9+/_-]{43,}={0,2}$/),
  // Bank C only: the Cardano member key file written by `pnpm keys:generate` (#10).
  CARDANO_MEMBER_KEY_FILE: path.optional(),
  // How `enforceable_after` is rounded up (#31): to a week, so the chain shows only a rough
  // tenor. "hour" is for showing Enforce live, and is taken only when DEMO_MODE is true.
  ENFORCE_ROUNDING: z.enum(["week", "hour"]).default("week"),
  // The platform's fee sponsor (#31): the only party, beside the title, that a Pledge
  // transaction may take inputs from or pay change to. Left out, the node does not pledge.
  FEE_SPONSOR_ADDRESS: z
    .string()
    .regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/)
    .optional(),
  // The other banks' nodes and the secret shared with each (#39), for Mode A terms. Left out,
  // the node takes part in no bank-confirmed sale.
  PEER_SECRETS_FILE: path.optional(),
  // The key of the bank's own loan system for the loan-booking API (#65). Left out, that API is off.
  LOAN_SYSTEM_API_KEY_FILE: path.optional(),
  // The bank's own core banking system, for step 11 (#44), and the file holding its token. Left
  // out, a disbursement is only logged. Amounts go there and nowhere else.
  CORE_BANKING_URL: httpUrl.transform(trimmed).optional(),
  CORE_BANKING_TOKEN_FILE: path.optional(),
  // The web app's origin: the one other origin the demo faucet answers (Bank C, demo mode only).
  WEB_ORIGIN: z
    .url({ protocol: /^https?$/ })
    .refine((value) => URL.canParse(value) && new URL(value).origin === value)
    .optional(),
  // The built console (apps/bank-console/dist). Left out, the node serves its API only.
  CONSOLE_DIST: path.optional(),
  // The one origin officers open the console on, such as http://bank-a.localhost:4101. With it,
  // a page asked for under any other host name is sent there, and nobody signs in anywhere else:
  // the session cookie is then never set for plain "localhost", where a browser would send it to
  // every other port of the machine as well (the web app's, another bank's).
  CONSOLE_ORIGIN: z
    .url({ protocol: /^https?$/ })
    .refine((value) => URL.canParse(value) && new URL(value).origin === value)
    .optional(),
  DEMO_MODE: flag,
});

type EnvValues = z.infer<typeof Env>;
type EnvKey = keyof EnvValues;

export type Config = Readonly<
  Omit<EnvValues, "SESSION_SECRET"> & {
    /** Network addresses for Midnight, validated by @clearshade/midnight. */
    midnight: MidnightNetworkConfig;
    /** What `GET /api/config` returns: public, sent before anyone signs in. */
    console: ConsoleConfig;
    /** The session secret as bytes. Never logged, never sent. */
    sessionSecret: Buffer;
  }
>;

/** What each variable must be. Fixed text: nothing from the environment is ever put in a message. */
const EXPECTED: Record<EnvKey, string> = {
  NODE_ENV: "development, test or production",
  LOG_LEVEL: "fatal, error, warn, info, debug or trace",
  BANK_ID: "bank-a, bank-b or bank-c",
  HOST: "a host name or IP address",
  PORT: "a port number from 0 to 65535",
  DATABASE_URL: "a postgres:// URL",
  SECRETS_DIR: "the folder of this bank's secret files",
  PLATFORM_API_URL: "an http or https URL",
  PLATFORM_API_KEY_FILE: "the path of the file holding this bank's platform API key",
  KOIOS_URL: "an https URL of a Koios test network (never mainnet), with no credentials or query",
  KOIOS_API_TOKEN: "a Koios token, or left out",
  CARDANO_DEPLOYMENT: "the path of the Cardano deployment file (deployments/preprod.json)",
  MIDNIGHT_DEPLOYMENT: "the path of the Midnight deployment file (deployments/midnight-preview.json)",
  MIDNIGHT_NETWORK_ID: "undeployed or preview",
  MIDNIGHT_NODE_URL: "an http or https URL, or left out for the network's preset",
  MIDNIGHT_INDEXER_URL: "an http or https URL, or left out for the network's preset",
  MIDNIGHT_INDEXER_WS_URL: "a ws or wss URL, or left out for the network's preset",
  PROOF_SERVER_URL:
    "an http URL on this machine, or on a private host named in PROOF_SERVER_ALLOWED_HOSTS; never a public address",
  PROOF_SERVER_ALLOWED_HOSTS: "container host names or private addresses separated by commas, or left out",
  MIDNIGHT_MIN_DUST: "a number of DUST",
  PRIVATE_STATE_DIR: "the folder of the Midnight private-state store",
  PRIVATE_STATE_PASSWORD_FILE: "the path of the file holding the private-state store's password",
  WALLET_STATE_DIR: "the folder the synced Midnight wallet state is kept in",
  CHECKER_PUBLIC_KEY: "32 bytes as 64 hexadecimal characters",
  SESSION_SECRET: "at least 32 random bytes, base64",
  CARDANO_MEMBER_KEY_FILE:
    "the path of Bank C's Cardano member key file; set for bank-c and for no other bank",
  ENFORCE_ROUNDING: "week, or hour when DEMO_MODE is true",
  FEE_SPONSOR_ADDRESS: "the fee sponsor's test-network address (addr_test1...), or left out",
  PEER_SECRETS_FILE: "the path of the peer secrets file (.keys/<bank>/peer-secrets.json), or left out",
  LOAN_SYSTEM_API_KEY_FILE: "the path of the file holding the loan system's API key, or left out",
  CORE_BANKING_URL: "the http or https URL of the bank's core banking system, or left out",
  CORE_BANKING_TOKEN_FILE: "the path of the file holding the core banking system's token, or left out",
  WEB_ORIGIN: "the web app's origin, such as http://localhost:3000, with no path, or left out",
  CONSOLE_ORIGIN: "the console's own origin, such as http://bank-a.localhost:4101, with no path, or left out",
  CONSOLE_DIST: "the folder of the built console, or left out",
  DEMO_MODE: "true or false",
};

/** The console's own variables (console-host.ts), named here so one error lists everything. */
const CONSOLE_VARIABLES = [
  "BANK_DISPLAY_NAME",
  "BANK_ROLES",
  "BANK_THEME",
  "CARDANO_TX_URL_TEMPLATE",
  "MIDNIGHT_TX_URL_TEMPLATE",
] as const;
const CONSOLE_EXPECTED: Record<(typeof CONSOLE_VARIABLES)[number], string> = {
  BANK_DISPLAY_NAME: "the bank's name as the console shows it, up to 60 characters",
  BANK_ROLES: "lender, importer-bank, or both with a comma between them",
  BANK_THEME: "bank-a, bank-b or bank-c, or left out to follow BANK_ID",
  CARDANO_TX_URL_TEMPLATE: "an https URL with {hash}, or left out",
  MIDNIGHT_TX_URL_TEMPLATE: "an https URL with {hash}, or left out",
};

/** Every variable the node reads. `.env.example` lists each one; a test checks that. */
export const CONFIG_VARIABLES: readonly string[] = [...Object.keys(Env.shape), ...CONSOLE_VARIABLES];

/** Thrown by `loadConfig`. Holds variable names only. */
export class ConfigError extends Error {
  readonly missing: readonly string[];
  readonly invalid: readonly string[];

  constructor(missing: string[], invalid: string[]) {
    const lines = [
      "Invalid configuration. The bank node did not start.",
      ...missing.map((name) => `  ${name}: missing. Expected ${expectedFor(name)}.`),
      ...invalid.map((name) => `  ${name}: not valid. Expected ${expectedFor(name)}.`),
      "See apps/bank-node/.env.example for every variable.",
    ];
    super(lines.join("\n"));
    this.name = "ConfigError";
    this.missing = missing;
    this.invalid = invalid;
  }
}

function expectedFor(name: string): string {
  if (name in EXPECTED) return EXPECTED[name as EnvKey];
  if (name in CONSOLE_EXPECTED) return CONSOLE_EXPECTED[name as keyof typeof CONSOLE_EXPECTED];
  return "a valid value";
}

/**
 * Reads and checks the configuration. Throws `ConfigError` if anything is missing or wrong.
 * A variable set to the empty string counts as not set.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const present: Record<string, string> = {};
  for (const name of CONFIG_VARIABLES) {
    const value = env[name];
    if (value !== undefined && value !== "") present[name] = value;
  }

  const missing = new Set<string>();
  const invalid = new Set<string>();
  const fault = (name: string) => (name in present ? invalid : missing).add(name);

  const parsed = Env.safeParse(present);
  if (!parsed.success) for (const issue of parsed.error.issues) fault(String(issue.path[0] ?? ""));

  // Bank C alone holds a Cardano member key (DESIGN §12.2).
  const bank = present.BANK_ID;
  if (bank === "bank-c" && !("CARDANO_MEMBER_KEY_FILE" in present)) missing.add("CARDANO_MEMBER_KEY_FILE");
  if (bank !== undefined && bank !== "bank-c" && "CARDANO_MEMBER_KEY_FILE" in present)
    invalid.add("CARDANO_MEMBER_KEY_FILE");

  // Rounding to the hour shows a loan's tenor almost exactly: for the demo only, never by accident.
  if (present.ENFORCE_ROUNDING === "hour" && present.DEMO_MODE !== "true") invalid.add("ENFORCE_ROUNDING");

  let consoleConfig: ConsoleConfig | undefined;
  try {
    consoleConfig = consoleConfigFromEnv(present);
  } catch (error) {
    // The console's error lists "<VARIABLE>: <what is wrong>" entries. Only the names are taken
    // from it. BANK_ID is reported by the check above; a theme that follows a bad BANK_ID is too.
    const message = error instanceof Error ? error.message : "";
    for (const name of CONSOLE_VARIABLES) {
      if (!new RegExp(`(?:^|[.;] )${name}\\b`).test(message)) continue;
      if (name === "BANK_THEME" && !("BANK_THEME" in present)) continue;
      fault(name);
    }
  }

  let midnight: MidnightNetworkConfig | undefined;
  if (parsed.success) {
    try {
      // Applied to the network this node is on, whatever MIDNIGHT_NETWORK_ID the caller's shell has.
      midnight = midnightConfigFromEnv(parsed.data.MIDNIGHT_NETWORK_ID, {
        MIDNIGHT_NETWORK_ID: parsed.data.MIDNIGHT_NETWORK_ID,
        ...(parsed.data.MIDNIGHT_NODE_URL ? { MIDNIGHT_NODE_URL: parsed.data.MIDNIGHT_NODE_URL } : {}),
        ...(parsed.data.MIDNIGHT_INDEXER_URL
          ? { MIDNIGHT_INDEXER_URL: parsed.data.MIDNIGHT_INDEXER_URL }
          : {}),
        ...(parsed.data.MIDNIGHT_INDEXER_WS_URL
          ? { MIDNIGHT_INDEXER_WS_URL: parsed.data.MIDNIGHT_INDEXER_WS_URL }
          : {}),
        ...(parsed.data.PROOF_SERVER_URL ? { PROOF_SERVER_URL: parsed.data.PROOF_SERVER_URL } : {}),
        ...(parsed.data.PROOF_SERVER_ALLOWED_HOSTS
          ? { PROOF_SERVER_ALLOWED_HOSTS: parsed.data.PROOF_SERVER_ALLOWED_HOSTS }
          : {}),
      });
    } catch (error) {
      // Only the proof-server rule can fail here: every other address was checked above.
      const message = error instanceof Error ? error.message : "";
      fault(message.includes("may list only") ? "PROOF_SERVER_ALLOWED_HOSTS" : "PROOF_SERVER_URL");
    }
  }

  if (missing.size > 0 || invalid.size > 0 || !parsed.success || !midnight || !consoleConfig)
    throw new ConfigError([...missing].sort(), [...invalid].sort());

  const { SESSION_SECRET, ...rest } = parsed.data;
  return Object.freeze({
    ...rest,
    midnight,
    console: consoleConfig,
    sessionSecret: Buffer.from(SESSION_SECRET, "base64"),
  });
}
