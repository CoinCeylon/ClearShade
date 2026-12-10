/*
 * pnpm docs:gen [--check]
 *
 * Fills the generated blocks of docs/CONTRACTS.md and docs/API.md (#52) and of the README (#53)
 * from the blueprint, the deployment files, the Aiken sources, DESIGN §5.7, the exported OpenAPI
 * documents and docs/demo-run.json. The hand-written text around the blocks is left as it is.
 *
 * With --check nothing is written: the script fails if a document is out of date. CI runs that.
 * It reads no network and no secret.
 */
import { resolve } from "node:path";

import { DOCUMENTS, generateDocs, PATHS, readInputs } from "./docs/generate.js";
import { cliOptions, ROOT, writeFileAtomic } from "./lib/env.js";

function main(): void {
  const options = cliOptions({ check: { type: "boolean" } });
  const inputs = readInputs(ROOT);
  const generated = generateDocs(inputs);
  const stale = DOCUMENTS.filter((name) => generated[name] !== inputs[name]);

  if (stale.length === 0) {
    console.log("The generated documents are up to date.");
    return;
  }
  if (options.check) {
    console.error(
      `Out of date: ${stale.map((name) => PATHS[name]).join(", ")}. Run pnpm docs:gen and commit the result.`,
    );
    process.exitCode = 1;
    return;
  }
  for (const name of stale) {
    writeFileAtomic(resolve(ROOT, PATHS[name]), generated[name]);
    console.log(`Wrote ${PATHS[name]}`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? `\n${error.message}` : error);
  process.exitCode = 1;
}
