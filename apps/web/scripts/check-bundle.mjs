// @ts-check
/*
 * Fails the build if anything secret reached the JavaScript that is sent to browsers.
 *
 * It reads every file under .next/static (the client bundle) and looks for:
 *   - a Blockfrost project ID (the same pattern as the repository's gitleaks rule);
 *   - the value of any secret-looking variable in the repository's .env or in the environment
 *     (a name with KEY, SECRET, TOKEN, PASSWORD, SEED or MNEMONIC that is not NEXT_PUBLIC_*, nor a
 *     public key or key hash: *PUBLIC_KEY, *KEY_HASH).
 *
 * It also reads .next/server, and fails if the end-to-end test wallet (#62) is in either: that
 * wallet is for tests only, and no build of the app may know it.
 *
 * It runs after `next build`. It prints file names and variable names only, never a value.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BLOCKFROST_PROJECT_ID = /\b(?:mainnet|preprod|preview)[A-Za-z0-9]{32}\b/;
const SECRET_NAME = /KEY|SECRET|TOKEN|PASSWORD|SEED|MNEMONIC/;
/**
 * Names that hold KEY but are public by design: a public key (CHECKER_PUBLIC_KEY, which the verify
 * page shows as NEXT_PUBLIC_CHECKER_PUBLIC_KEY) or a key hash (public on Cardano).
 */
const PUBLIC_NAME = /(?:PUBLIC_KEY|KEY_HASH)$/;
/** Shorter values are too likely to appear in code by chance to mean anything. */
const MIN_SECRET_LENGTH = 16;

/**
 * The two names the end-to-end test wallet goes by: the wallet's name under `window.cardano` and
 * the function its page side calls. The same text as SHIM_WALLET_ID and SHIM_BRIDGE in
 * e2e/fixtures/wallet-shim.ts; a test there holds them equal.
 */
export const TEST_WALLET_MARKERS = ["e2etest", "__e2eCip30"];

/**
 * The secret-looking values among some variables: everything public or too short is left out.
 * @param {Record<string, string | undefined>} variables
 * @returns {{ name: string; value: string }[]}
 */
export function secretsIn(variables) {
  return Object.entries(variables).flatMap(([name, value]) =>
    value !== undefined &&
    SECRET_NAME.test(name) &&
    !name.startsWith("NEXT_PUBLIC_") &&
    !PUBLIC_NAME.test(name) &&
    value.length >= MIN_SECRET_LENGTH
      ? [{ name, value }]
      : [],
  );
}

/**
 * The NAME=value lines of an env file. Quotes round a value are removed.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnvFile(text) {
  /** @type {Record<string, string>} */
  const variables = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || match[1] === undefined || match[2] === undefined) continue;
    variables[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return variables;
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function filesUnder(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

/**
 * What must not be in the client bundle but is. Names only.
 * @param {string} directory The client bundle: .next/static.
 * @param {{ name: string; value: string }[]} secrets
 * @returns {{ file: string; what: string }[]}
 */
export function findLeaks(directory, secrets) {
  /** @type {{ file: string; what: string }[]} */
  const leaks = [];
  for (const path of filesUnder(directory)) {
    const text = readFileSync(path, "latin1");
    const file = relative(directory, path);
    if (BLOCKFROST_PROJECT_ID.test(text)) leaks.push({ file, what: "a Blockfrost project ID" });
    for (const secret of secrets) {
      if (text.includes(secret.value)) leaks.push({ file, what: `the value of ${secret.name}` });
    }
  }
  return leaks;
}

/**
 * The files of a build that hold the end-to-end test wallet.
 * @param {string} directory
 * @returns {{ file: string; what: string }[]}
 */
export function findTestWallet(directory) {
  return filesUnder(directory).flatMap((path) => {
    const text = readFileSync(path, "latin1");
    return TEST_WALLET_MARKERS.some((marker) => text.includes(marker))
      ? [{ file: relative(directory, path), what: "the end-to-end test wallet" }]
      : [];
  });
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundle = resolve(here, "../.next/static");
  if (!existsSync(bundle)) {
    process.stderr.write("check-bundle: .next/static does not exist. Run `next build` first.\n");
    process.exit(1);
  }
  const envFile = resolve(here, "../../../.env");
  const fromFile = existsSync(envFile) ? parseEnvFile(readFileSync(envFile, "utf8")) : {};
  const leaks = findLeaks(bundle, secretsIn({ ...process.env, ...fromFile }));
  const server = resolve(here, "../.next/server");
  const testWallet = [bundle, ...(existsSync(server) ? [server] : [])].flatMap((directory) =>
    findTestWallet(directory).map(({ file, what }) => ({
      file: join(relative(resolve(here, ".."), directory), file),
      what,
    })),
  );
  if (leaks.length === 0 && testWallet.length === 0) {
    process.stdout.write(
      "check-bundle: no Blockfrost project ID and no secret value in the client bundle, and no test wallet in the build.\n",
    );
    return;
  }
  for (const found of [...leaks, ...testWallet])
    process.stderr.write(`check-bundle: ${found.file} contains ${found.what}\n`);
  if (leaks.length > 0)
    process.stderr.write("check-bundle: a secret reached the browser bundle. The build is refused.\n");
  if (testWallet.length > 0)
    process.stderr.write("check-bundle: the test wallet is for tests only. The build is refused.\n");
  process.exit(1);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
