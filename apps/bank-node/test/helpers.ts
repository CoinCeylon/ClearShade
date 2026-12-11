/*
 * Shared test set-up for the bank node.
 *
 * TEST VALUES ONLY. Every "secret" below is a fixed, obvious byte pattern written in this file,
 * so that no test ever generates key material, and so that a test can look for each value in
 * what the node sends and logs. None of them is, or was ever, used anywhere real.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PROBLEM_TYPES, ProblemDetails, type ProblemSlug } from "@clearshade/shared";
import { expect } from "vitest";

import { buildApp, type App, type AppDeps } from "../src/app.js";
import { createAudit } from "../src/audit.js";
import { loadConfig, type Config } from "../src/config.js";
import type { Db } from "../src/db/client.js";
import type { Readiness } from "../src/health.js";
import { mnemonicKeyHash } from "../src/keys/derive.js";
import type { MidnightStatus } from "../src/midnight/client.js";
import { createScrubber, type Scrubber } from "../src/scrubber.js";
import { loadSecrets, SECRET_FILES, type Secrets } from "../src/secrets.js";

/** TEST VALUES: 32 bytes of one repeated byte each, as hex. */
export const TEST_SECRETS = {
  walletSeed: "a1".repeat(32),
  memberSecret: "b2".repeat(32),
  pepper: "c3".repeat(32),
  /** The root the one-time keys of every test derive from. */
  oneTimeRoot: "01".repeat(32),
  platformApiKey: `cs_test_${"testonly".repeat(4)}`,
  privateStatePassword: "Test-only-password-1!",
} as const;

/** TEST VALUE: the session secret, 32 bytes of 0x07. */
export const TEST_SESSION_SECRET = Buffer.alloc(32, 7).toString("base64");

/**
 * TEST VALUE: the all-zero-entropy recovery phrase from the public BIP-39 test vectors. It is
 * printed in the BIP itself and holds nothing.
 */
export const TEST_MNEMONIC = [...Array<string>(23).fill("abandon"), "art"];
/** The payment key hash of that phrase's first key (public). derive.test.ts pins its value. */
export const TEST_MNEMONIC_KEY_HASH = await mnemonicKeyHash(TEST_MNEMONIC);

/** Each of the test secrets, in every form a leak could take. */
export function secretForms(): string[] {
  const forms: string[] = [];
  for (const hex of [
    TEST_SECRETS.walletSeed,
    TEST_SECRETS.memberSecret,
    TEST_SECRETS.pepper,
    TEST_SECRETS.oneTimeRoot,
    Buffer.from(TEST_SESSION_SECRET, "base64").toString("hex"),
  ]) {
    const bytes = Buffer.from(hex, "hex");
    forms.push(hex, hex.toUpperCase(), bytes.toString("base64"), bytes.toString("base64url"));
  }
  forms.push(TEST_SECRETS.platformApiKey, TEST_SECRETS.privateStatePassword, TEST_MNEMONIC.join(" "));
  return forms;
}

export type SecretFiles = { dir: string; apiKeyFile: string; passwordFile: string; cardanoKeyFile: string };

/** Writes a bank's secret files, owner-only, into a new temporary folder. */
export function writeSecretFiles(options: { bankC?: boolean } = {}): SecretFiles {
  const dir = mkdtempSync(join(tmpdir(), "bank-node-secrets-"));
  const write = (path: string, content: string) => {
    writeFileSync(path, `${content}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
  write(join(dir, SECRET_FILES.walletSeed), TEST_SECRETS.walletSeed);
  write(join(dir, SECRET_FILES.memberSecret), TEST_SECRETS.memberSecret);
  write(join(dir, SECRET_FILES.pepper), TEST_SECRETS.pepper);
  write(join(dir, SECRET_FILES.oneTimeRoot), TEST_SECRETS.oneTimeRoot);
  const apiKeyFile = write(join(dir, "platform-api-key"), TEST_SECRETS.platformApiKey);
  const passwordFile = write(join(dir, "private-state-password"), TEST_SECRETS.privateStatePassword);
  const cardanoKeyFile = join(dir, "bank-c-member.json");
  if (options.bankC)
    write(
      cardanoKeyFile,
      JSON.stringify({
        role: "bank-c-member",
        network: "preprod",
        mnemonic: TEST_MNEMONIC.join(" "),
        keyHash: TEST_MNEMONIC_KEY_HASH,
      }),
    );
  mkdirSync(join(dir, "private-state"), { recursive: true });
  return { dir, apiKeyFile, passwordFile, cardanoKeyFile };
}

/** A complete, valid environment for Bank A. Every address is on this machine; nothing is called. */
export function validEnv(
  files: Pick<SecretFiles, "dir" | "apiKeyFile" | "passwordFile">,
): Record<string, string> {
  return {
    NODE_ENV: "test",
    LOG_LEVEL: "info",
    BANK_ID: "bank-a",
    BANK_DISPLAY_NAME: "Bank A (Colombo)",
    BANK_ROLES: "lender",
    PORT: "0",
    DATABASE_URL: "postgres://bank_a:placeholder@127.0.0.1:5432/bank_a",
    SECRETS_DIR: files.dir,
    PLATFORM_API_URL: "http://127.0.0.1:4000",
    PLATFORM_API_KEY_FILE: files.apiKeyFile,
    CARDANO_DEPLOYMENT: "deployments/preprod.json",
    MIDNIGHT_DEPLOYMENT: "deployments/midnight-preview.json",
    MIDNIGHT_NETWORK_ID: "preview",
    PRIVATE_STATE_DIR: join(files.dir, "private-state"),
    PRIVATE_STATE_PASSWORD_FILE: files.passwordFile,
    WALLET_STATE_DIR: join(files.dir, "wallet-state"),
    CHECKER_PUBLIC_KEY: "d4".repeat(32),
    SESSION_SECRET: TEST_SESSION_SECRET,
  };
}

/** The configuration of one bank over a set of test secret files. */
export function loadConfigFor(files: SecretFiles, bankId: "bank-a" | "bank-b" | "bank-c" = "bank-a"): Config {
  return loadConfig({
    ...validEnv(files),
    BANK_ID: bankId,
    ...(bankId === "bank-c"
      ? { BANK_ROLES: "importer-bank", CARDANO_MEMBER_KEY_FILE: files.cardanoKeyFile }
      : {}),
  });
}

/** Collects the log lines an app writes, as text and as parsed JSON. */
export class LogCapture {
  readonly lines: string[] = [];

  write(line: string): void {
    this.lines.push(line);
  }

  get text(): string {
    return this.lines.join("");
  }

  records(): Record<string, unknown>[] {
    return this.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}

export const READY_WALLET: MidnightStatus = {
  phase: "ready",
  synced: true,
  dust: 500n * 10n ** 15n,
  lowDust: false,
  member: true,
};

export const passingReadiness = (wallet: MidnightStatus = READY_WALLET): Readiness => ({
  checks: {
    database: () => Promise.resolve(),
    platform: () => Promise.resolve(),
    koios: () => Promise.resolve(),
    proofServer: () => Promise.resolve(),
    midnightIndexer: () => Promise.resolve(),
  },
  wallet: () => Promise.resolve(wallet),
});

export type TestApp = {
  app: App;
  config: Config;
  logs: LogCapture;
  scrubber: Scrubber;
  secrets: Secrets;
  files: SecretFiles;
  poolEnded: () => number;
};

/**
 * An app with the test secrets loaded and fake dependencies. Pass `db` for routes that read the
 * database; without it, any query fails the test that made it.
 */
export async function testApp(
  options: { env?: Record<string, string>; deps?: Partial<AppDeps>; db?: Db; bankC?: boolean } = {},
): Promise<TestApp> {
  const files = writeSecretFiles({ bankC: options.bankC ?? false });
  const config = loadConfig({
    ...validEnv(files),
    ...(options.bankC ? { BANK_ID: "bank-c", CARDANO_MEMBER_KEY_FILE: files.cardanoKeyFile } : {}),
    ...options.env,
  });
  const scrubber = createScrubber();
  const secrets = loadSecrets(config, scrubber);
  scrubber.addBytes(config.sessionSecret);
  const logs = new LogCapture();
  let ended = 0;
  const db =
    options.db ??
    (new Proxy(
      {},
      {
        get: () => {
          throw new Error("this test gave the app no database");
        },
      },
    ) as Db);
  const app = await buildApp(config, {
    pool: {
      end: () => {
        ended += 1;
        return Promise.resolve();
      },
    },
    db,
    scrubber,
    audit: createAudit(db, scrubber),
    readiness: passingReadiness(),
    logStream: logs,
    ...options.deps,
  });
  return { app, config, logs, scrubber, secrets, files, poolEnded: () => ended };
}

type Answer = { statusCode: number; headers: Record<string, unknown>; body: string };

/**
 * Checks that a response is a problem document of the given type: the content type, the shared
 * schema (strict, so no extra member), the status, `instance`, and the request ID in both places.
 */
export function expectProblem(response: Answer, status: number, slug: ProblemSlug): ProblemDetails {
  expect(response.statusCode).toBe(status);
  expect(response.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
  const problem = ProblemDetails.parse(JSON.parse(response.body));
  expect(problem.type).toBe(PROBLEM_TYPES[slug]);
  expect(problem.status).toBe(status);
  expect(problem.instance).toMatch(/^\//);
  expect(problem.requestId).toBeTruthy();
  expect(response.headers["x-request-id"]).toBe(problem.requestId);
  return problem;
}
