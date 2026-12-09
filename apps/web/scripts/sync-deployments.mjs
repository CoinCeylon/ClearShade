// @ts-check
/*
 * Copies the public facts about ClearShade's Cardano deployment into the web app.
 *
 *   from  deployments/preprod.json            (written by the deploy script, #10)
 *   to    apps/web/generated/deployments.json (git-ignored; read by lib/chain/deployments.ts)
 *
 * Only the fields the verify page needs are copied: the network, and the policy IDs, asset names
 * and script addresses of the registry, the title and the deposit token. Everything else in the
 * source file stays out of the browser bundle.
 *
 * It runs on install and before every `dev` and `build`. Before anything is deployed the source
 * file does not exist; every part is then written as null and the verify page says so.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = resolve(here, "../../../deployments/preprod.json");
const TARGET = resolve(here, "../generated/deployments.json");

const POLICY_ID = /^[0-9a-f]{56}$/;
const ASSET_NAME = /^(?:[0-9a-f]{2}){0,32}$/;
/** A test-network address. A mainnet address (addr1…) does not match. */
const TEST_ADDRESS = /^addr_test1[02-9ac-hj-np-z]{50,110}$/;

/**
 * @param {unknown} value
 * @returns {Record<string, unknown> | null}
 */
function objectOrNull(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * @param {Record<string, unknown>} part
 * @param {string} field
 * @param {RegExp} pattern
 * @param {string} where
 * @returns {string}
 */
function field(part, field, pattern, where) {
  const value = part[field];
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`deployments/preprod.json: ${where}.${field} is missing or not in the expected form`);
  return value;
}

/**
 * The public part of a deployment file. `undefined` means there is no file yet.
 * @param {unknown} source
 */
export function publicDeployments(source) {
  if (source === undefined) return { network: "preprod", registry: null, title: null, deposit: null };

  const file = objectOrNull(source);
  if (!file) throw new Error("deployments/preprod.json: expected a JSON object");
  // Test networks only: a file for any other network stops the build.
  if (file.network !== "preprod" || file.networkId !== 0)
    throw new Error('deployments/preprod.json: network must be "preprod" with networkId 0');

  const registry = objectOrNull(file.registry);
  const title = objectOrNull(file.title);
  const deposit = objectOrNull(file.deposit);
  return {
    network: "preprod",
    registry: registry && {
      policyId: field(registry, "policyId", POLICY_ID, "registry"),
      assetName: field(registry, "assetName", ASSET_NAME, "registry"),
      address: field(registry, "address", TEST_ADDRESS, "registry"),
    },
    title: title && {
      policyId: field(title, "policyId", POLICY_ID, "title"),
      address: field(title, "address", TEST_ADDRESS, "title"),
    },
    deposit: deposit && {
      policyId: field(deposit, "policyId", POLICY_ID, "deposit"),
      assetName: field(deposit, "assetName", ASSET_NAME, "deposit"),
    },
  };
}

function main() {
  const source = existsSync(SOURCE)
    ? /** @type {unknown} */ (JSON.parse(readFileSync(SOURCE, "utf8")))
    : undefined;
  const result = publicDeployments(source);
  mkdirSync(dirname(TARGET), { recursive: true });
  writeFileSync(TARGET, `${JSON.stringify(result, null, 2)}\n`);
  const live = [result.registry && "registry", result.title && "title", result.deposit && "deposit"].filter(
    Boolean,
  );
  process.stdout.write(
    `sync-deployments: ${live.length > 0 ? live.join(", ") : "nothing"} deployed on Preprod; wrote generated/deployments.json\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
