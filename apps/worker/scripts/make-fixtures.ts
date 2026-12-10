/**
 * Writes the fixture PDFs of the AI check (issue #41, step 10) to `apps/worker/fixtures/pdf/`.
 *
 *   pnpm --filter @clearshade/worker fixtures           write the files
 *   pnpm --filter @clearshade/worker fixtures --check   compare them with what would be written
 *
 * The files are committed. The generator gives the same bytes on every run, and a test compares.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { FIXTURE_NAMES, FIXTURES } from "./fixtures/documents.js";

const folder = fileURLToPath(new URL("../fixtures/pdf/", import.meta.url));
const check = process.argv.includes("--check");

let stale = 0;
await mkdir(folder, { recursive: true });
for (const name of FIXTURE_NAMES) {
  const bytes = await FIXTURES[name]();
  if (check) {
    const stored = await readFile(`${folder}${name}`).catch(() => undefined);
    const same = stored !== undefined && Buffer.compare(stored, bytes) === 0;
    if (!same) stale += 1;
    process.stdout.write(`${same ? "same   " : "differs"}  ${name}\n`);
  } else {
    await writeFile(`${folder}${name}`, bytes);
    process.stdout.write(`wrote  ${name}  ${bytes.length} bytes\n`);
  }
}
if (stale > 0) {
  process.stderr.write(`${stale} fixture file(s) differ: run the generator without --check\n`);
  process.exitCode = 1;
}
