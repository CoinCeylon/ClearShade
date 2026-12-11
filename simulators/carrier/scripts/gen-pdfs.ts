/*
 * Puts the bills' PDFs in simulators/carrier/pdfs.
 *
 *   pnpm --filter @clearshade/sim-carrier gen:pdfs
 *
 * The PDF of CS-DOL-000123 is the bill of lading of the AI check's fixtures (issue #41), byte for
 * byte: `apps/worker/fixtures/pdf/bill-of-lading.pdf`, which `pnpm --filter @clearshade/worker
 * fixtures` makes. The title is issued with this file's hash in its document commitment, so the
 * same file uploaded for the AI check passes rule R11. A copy that differed by one byte would not.
 *
 * Every document here is fictional: no real carrier, shipper, vessel or cargo.
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const SOURCES: Record<string, string> = {
  "CS-DOL-000123.pdf": "../../../apps/worker/fixtures/pdf/bill-of-lading.pdf",
};

const folder = fileURLToPath(new URL("../pdfs/", import.meta.url));
mkdirSync(folder, { recursive: true });
for (const [name, source] of Object.entries(SOURCES)) {
  const from = fileURLToPath(new URL(source, import.meta.url));
  copyFileSync(from, `${folder}${name}`);
  const hash = createHash("sha256")
    .update(readFileSync(`${folder}${name}`))
    .digest("hex");
  console.log(`pdfs/${name}  SHA-256 ${hash}`);
}
