// @ts-check
/*
 * Fails the build if the console could reach anything but the bank node that serves it, or if the
 * page would break the node's Content-Security-Policy.
 *
 * It reads every file in dist/ and looks for:
 *   - a platform API path (`/v1/`): the console must never call the platform (threat T24);
 *   - a web address, other than the few that libraries carry as names and never fetch
 *     (XML namespaces, links to documentation in error messages);
 *   - an inline <script> or <style>, or an inline event handler, in index.html;
 *   - an index.html without the nonce placeholder that the node replaces;
 *   - the end-to-end test wallet (#62), which is for tests only.
 *
 * It runs after `vite build`. It prints file names and what was found, nothing else.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The same text as CSP_NONCE_PLACEHOLDER in apps/bank-node/src/console-host.ts. */
export const NONCE_PLACEHOLDER = "__CSP_NONCE__";

/**
 * Hosts that appear in the bundle as text and are never requested. Each is a name inside a
 * library, not an address the console opens. Anything not listed here fails the build.
 */
export const NAMED_NOT_FETCHED = [
  "www.w3.org", // XML, SVG and MathML namespace names in React DOM
  "react.dev", // the link in React's error messages
  "reactrouter.com", // a link in a React Router error message
  "github.com", // a link in a React Router comment
  "localhost", // React Router parses relative addresses against a made-up base
  "json-schema.org", // names of JSON Schema dialects in zod
  "tailwindcss.com", // the licence line at the top of the style sheet
];

/**
 * The two names the end-to-end test wallet goes by. The same text as SHIM_WALLET_ID and SHIM_BRIDGE
 * in e2e/fixtures/wallet-shim.ts; a test there holds them equal.
 */
export const TEST_WALLET_MARKERS = ["e2etest", "__e2eCip30"];

const TEXT_FILE = /\.(?:js|mjs|css|html|json|map|txt|svg)$/;
const WEB_ADDRESS = /\bhttps?:\/\/([A-Za-z0-9.-]+)/g;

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
 * What is wrong with one file of the bundle.
 * @param {string} name
 * @param {string} text
 * @returns {string[]}
 */
export function problemsIn(name, text) {
  /** @type {string[]} */
  const problems = [];
  if (text.includes("/v1/")) problems.push("a platform API path (/v1/)");

  const hosts = new Set();
  for (const match of text.matchAll(WEB_ADDRESS)) {
    const host = (match[1] ?? "").toLowerCase().replace(/\.$/, "");
    if (!NAMED_NOT_FETCHED.includes(host)) hosts.add(host);
  }
  for (const host of hosts) problems.push(`a web address on another host (${host})`);

  if (TEST_WALLET_MARKERS.some((marker) => text.includes(marker)))
    problems.push("the end-to-end test wallet");

  if (name.endsWith(".html")) {
    if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(text)) problems.push("an inline <script>");
    if (/<style[\s>]/i.test(text)) problems.push("an inline <style>");
    if (/\son[a-z]+\s*=/i.test(text)) problems.push("an inline event handler");
    if (/\sstyle\s*=/i.test(text)) problems.push("an inline style attribute");
    if (name === "index.html" && !text.includes(`nonce="${NONCE_PLACEHOLDER}"`))
      problems.push(`no nonce="${NONCE_PLACEHOLDER}" for the node to replace`);
  }
  return problems;
}

/**
 * @param {string} directory The built console: dist/.
 * @returns {{ file: string; what: string }[]}
 */
export function checkBundle(directory) {
  return filesUnder(directory)
    .filter((path) => TEXT_FILE.test(path))
    .flatMap((path) => {
      const file = relative(directory, path);
      return problemsIn(file, readFileSync(path, "utf8")).map((what) => ({ file, what }));
    });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
  if (!existsSync(join(dist, "index.html"))) {
    process.stderr.write("check-bundle: dist/index.html is missing. Run the build first.\n");
    process.exit(1);
  }
  const found = checkBundle(dist);
  if (found.length > 0) {
    for (const { file, what } of found) process.stderr.write(`check-bundle: ${file} contains ${what}\n`);
    process.exit(1);
  }
  process.stdout.write(
    "check-bundle: the console calls only its own node, and the page fits the node's Content-Security-Policy.\n",
  );
}
