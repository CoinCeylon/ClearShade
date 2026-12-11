/*
 * Copies the bank node's OpenAPI document to docs/openapi/bank-node.json, where pnpm docs:gen
 * reads it. The node writes its own copy at apps/bank-node/openapi.json.
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const from = resolve(root, "apps/bank-node/openapi.json");
const to = resolve(root, "docs/openapi/bank-node.json");
mkdirSync(dirname(to), { recursive: true });
copyFileSync(from, to);
console.log(`Wrote ${to}`);
