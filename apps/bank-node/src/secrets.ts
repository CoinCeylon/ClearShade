/*
 * The bank's secret files (#30, step 3). They live in SECRETS_DIR (.keys/<bank>/, which git
 * ignores) and are read once, at start-up:
 *
 *   midnight-wallet.seed   the Midnight wallet's seed (#11)                    32 bytes, hex
 *   member-secret.hex      the Midnight member secret (#12)                    32 bytes, hex
 *   pepper.hex             the consortium's shared pepper for shipment keys    32 bytes, hex
 *   one-time-root.seed     the root of the one-time pledge keys (keys:init)    32 bytes, hex
 *
 * and, by their own paths: the platform API key, the private-state store's password, and for
 * Bank C only the Cardano member key file written by `pnpm keys:generate` (#10).
 *
 * Every file must exist and, where the system has file modes (Linux, macOS, WSL), be readable
 * by its owner only. An error names the file, never its content. The values are held in a
 * `Secrets` object that does not print: `JSON.stringify`, `util.inspect` and a template string
 * all give "[secrets]".
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";

import { z } from "zod";

import type { BankId, Config } from "./config.js";
import type { Scrubber } from "./scrubber.js";

export const SECRET_FILES = {
  walletSeed: "midnight-wallet.seed",
  memberSecret: "member-secret.hex",
  pepper: "pepper.hex",
  oneTimeRoot: "one-time-root.seed",
} as const;

/** One line per file that is missing, too open or malformed. Thrown together, so one start shows all. */
export class SecretsError extends Error {
  readonly problems: readonly string[];
  constructor(problems: string[]) {
    super(
      [
        "The bank node's secret files are not ready. It did not start.",
        ...problems.map((p) => `  ${p}`),
      ].join("\n"),
    );
    this.name = "SecretsError";
    this.problems = problems;
  }
}

/** The key file `pnpm keys:generate` writes for a Cardano role (scripts/src/lib/keys.ts). */
const CardanoKeyFile = z.looseObject({
  role: z.literal("bank-c-member"),
  network: z.enum(["preprod", "devnet"]),
  mnemonic: z.string().regex(/^[a-z]+(?: [a-z]+){11,23}$/),
  keyHash: z.string().regex(/^[0-9a-f]{56}$/),
});

type Values = {
  walletSeed: string;
  memberSecret: Uint8Array;
  pepper: Uint8Array;
  oneTimeRoot: Uint8Array;
  platformApiKey: string;
  privateStatePassword: string;
  cardanoMember: { words: string[]; keyHash: string } | undefined;
};

/** The loaded secrets. Only keys/key-manager.ts, the platform client and the Midnight client read them. */
export class Secrets {
  readonly #values: Values;

  constructor(values: Values) {
    this.#values = values;
  }

  /** For the key manager and the two clients. Never pass the result on, log it or return it. */
  reveal(): Readonly<Values> {
    return this.#values;
  }

  toJSON(): string {
    return "[secrets]";
  }
  toString(): string {
    return "[secrets]";
  }
  [inspect.custom](): string {
    return "[secrets]";
  }
}

export type SecretsOptions = {
  /** False on Windows, which has no owner-only file mode to check. */
  checkModes?: boolean;
};

const HEX_32 = /^[0-9a-f]{64}$/;

/**
 * Reads every secret file, checks it, and registers each value with the scrubber. Throws
 * `SecretsError` listing every file at fault.
 */
export function loadSecrets(
  config: Pick<
    Config,
    | "BANK_ID"
    | "SECRETS_DIR"
    | "PLATFORM_API_KEY_FILE"
    | "PRIVATE_STATE_PASSWORD_FILE"
    | "CARDANO_MEMBER_KEY_FILE"
  >,
  scrubber: Scrubber,
  options: SecretsOptions = {},
): Secrets {
  const checkModes = options.checkModes ?? process.platform !== "win32";
  const problems: string[] = [];

  /** The trimmed content of a file, or undefined after noting why it cannot be used. */
  const read = (path: string, what: string): string | undefined => {
    let mode: number;
    try {
      const stats = statSync(path);
      if (!stats.isFile()) {
        problems.push(`${path}: not a file (${what}).`);
        return undefined;
      }
      mode = stats.mode & 0o777;
    } catch {
      problems.push(`${path}: missing (${what}).`);
      return undefined;
    }
    if (checkModes && (mode & 0o077) !== 0) {
      problems.push(
        `${path}: readable by others (mode ${mode.toString(8).padStart(4, "0")}). Run: chmod 600 on it.`,
      );
      return undefined;
    }
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      problems.push(`${path}: cannot be read (${what}).`);
      return undefined;
    }
  };

  const hex32 = (name: keyof typeof SECRET_FILES, what: string): string | undefined => {
    const path = join(config.SECRETS_DIR, SECRET_FILES[name]);
    const content = read(path, what);
    if (content === undefined) return undefined;
    if (!HEX_32.test(content)) {
      problems.push(`${path}: not 32 bytes as 64 lower-case hexadecimal characters (${what}).`);
      return undefined;
    }
    return content;
  };

  const walletSeed = hex32("walletSeed", "the Midnight wallet seed; pnpm midnight:wallet new --party <bank>");
  const memberSecret = hex32(
    "memberSecret",
    "the Midnight member secret; pnpm midnight:member gen --party <bank>",
  );
  const pepper = hex32("pepper", "the consortium's pepper, given to each member bank");
  const oneTimeRoot = hex32(
    "oneTimeRoot",
    "the root of the one-time keys; pnpm --filter @clearshade/bank-node keys:init",
  );

  const platformApiKey = read(config.PLATFORM_API_KEY_FILE, "this bank's platform API key");
  if (platformApiKey !== undefined && !/^cs_test_[A-Za-z0-9_-]{20,}$/.test(platformApiKey))
    problems.push(`${config.PLATFORM_API_KEY_FILE}: not a platform API key for a test network (cs_test_…).`);

  const privateStatePassword = read(config.PRIVATE_STATE_PASSWORD_FILE, "the private-state store's password");
  if (privateStatePassword !== undefined && privateStatePassword.length < 16)
    problems.push(`${config.PRIVATE_STATE_PASSWORD_FILE}: shorter than 16 characters.`);

  let cardanoMember: Values["cardanoMember"];
  if (config.CARDANO_MEMBER_KEY_FILE !== undefined) {
    const content = read(config.CARDANO_MEMBER_KEY_FILE, "Bank C's Cardano member key; pnpm keys:generate");
    if (content !== undefined) {
      let parsed: ReturnType<typeof CardanoKeyFile.safeParse> | undefined;
      try {
        parsed = CardanoKeyFile.safeParse(JSON.parse(content));
      } catch {
        parsed = undefined;
      }
      if (parsed?.success)
        cardanoMember = { words: parsed.data.mnemonic.split(" "), keyHash: parsed.data.keyHash };
      else
        problems.push(
          `${config.CARDANO_MEMBER_KEY_FILE}: not the bank-c-member key file of pnpm keys:generate.`,
        );
    }
  }

  if (problems.length > 0) throw new SecretsError(problems);
  // Every value is defined here: a missing one added a problem above.
  if (
    walletSeed === undefined ||
    memberSecret === undefined ||
    pepper === undefined ||
    oneTimeRoot === undefined ||
    platformApiKey === undefined ||
    privateStatePassword === undefined
  )
    throw new SecretsError(["a secret file could not be read"]);
  requireBankC(config.BANK_ID, cardanoMember);

  const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
  const values: Values = {
    walletSeed,
    memberSecret: bytes(memberSecret),
    pepper: bytes(pepper),
    oneTimeRoot: bytes(oneTimeRoot),
    platformApiKey,
    privateStatePassword,
    cardanoMember,
  };

  scrubber.addBytes(bytes(walletSeed));
  scrubber.addBytes(values.memberSecret);
  scrubber.addBytes(values.pepper);
  scrubber.addBytes(values.oneTimeRoot);
  scrubber.addText(platformApiKey);
  scrubber.addText(privateStatePassword);
  if (cardanoMember) scrubber.addText(cardanoMember.words.join(" "));
  return new Secrets(values);
}

/**
 * Reads one more secret given by its own path (the loan system's API key): owner-only, at least
 * `minLength` characters. Registers it with the scrubber. An error names the file only.
 */
export function readSecretFile(
  path: string,
  what: string,
  scrubber: Scrubber,
  options: { minLength: number; checkModes?: boolean },
): string {
  const checkModes = options.checkModes ?? process.platform !== "win32";
  let content: string;
  try {
    const stats = statSync(path);
    if (!stats.isFile()) throw new SecretsError([`${path}: not a file (${what}).`]);
    if (checkModes && (stats.mode & 0o077) !== 0)
      throw new SecretsError([`${path}: readable by others. Run: chmod 600 on it.`]);
    content = readFileSync(path, "utf8").trim();
  } catch (error) {
    if (error instanceof SecretsError) throw error;
    throw new SecretsError([`${path}: missing (${what}).`]);
  }
  if (content.length < options.minLength)
    throw new SecretsError([`${path}: shorter than ${options.minLength} characters (${what}).`]);
  scrubber.addText(content);
  return content;
}

function requireBankC(bank: BankId, cardanoMember: Values["cardanoMember"]): void {
  if ((bank === "bank-c") !== (cardanoMember !== undefined))
    throw new SecretsError([
      bank === "bank-c"
        ? "CARDANO_MEMBER_KEY_FILE: Bank C needs its Cardano member key."
        : "CARDANO_MEMBER_KEY_FILE: only Bank C holds a Cardano member key.",
    ]);
}
