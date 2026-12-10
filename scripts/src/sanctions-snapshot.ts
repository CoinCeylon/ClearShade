/*
 * pnpm sanctions:snapshot --retrieved <YYYY-MM-DD> --terms "<what the terms of use allow, who checked>"
 *     [--ofac-sdn <sdn.csv> --ofac-url <where it was downloaded>] [--ofac-alt <alt.csv>]
 *     [--un <consolidated.xml> --un-url <where it was downloaded>]
 *     [--out <folder>]
 *
 * Builds the sanctions snapshot that rule R12 screens against (#59) from raw list files a person
 * downloaded from the official sources. Run by hand. It reads those files and writes two files into
 * --out (default apps/worker/data/sanctions): snapshot-<date>.json.gz and manifest.json. It makes no
 * network request, and it prints counts and hashes, never a listed name.
 *
 * Point the worker at the result with SANCTIONS_MANIFEST_FILE. Commit the snapshot only if every
 * source's terms of use allow redistribution and the file is under about 5 MB.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { cliOptions, ROOT, run, writeFileAtomic } from "./lib/env.js";
import { makeSnapshot, MAX_COMMITTED_BYTES, type RawFile } from "./lib/sanctions-snapshot.js";

const raw = (path: string): RawFile => ({ name: basename(path), bytes: readFileSync(path) });

run(() => {
  const options = cliOptions({
    retrieved: { type: "string" },
    terms: { type: "string" },
    "ofac-sdn": { type: "string" },
    "ofac-alt": { type: "string" },
    "ofac-url": { type: "string" },
    un: { type: "string" },
    "un-url": { type: "string" },
    out: { type: "string" },
  });
  const retrievedAt = options.retrieved;
  if (retrievedAt === undefined || !/^\d{4}-\d{2}-\d{2}$/.test(retrievedAt))
    throw new Error("--retrieved <YYYY-MM-DD> is required: the day the raw files were downloaded");
  if (options["ofac-sdn"] !== undefined && options["ofac-url"] === undefined)
    throw new Error("--ofac-url is required with --ofac-sdn: record where the file was downloaded");
  if (options["ofac-alt"] !== undefined && options["ofac-sdn"] === undefined)
    throw new Error("--ofac-alt needs --ofac-sdn");
  if (options.un !== undefined && options["un-url"] === undefined)
    throw new Error("--un-url is required with --un: record where the file was downloaded");

  const made = makeSnapshot({
    retrievedAt,
    termsOfUse: options.terms ?? "",
    ...(options["ofac-sdn"] !== undefined
      ? {
          ofac: {
            url: options["ofac-url"] ?? "",
            sdn: raw(options["ofac-sdn"]),
            ...(options["ofac-alt"] !== undefined ? { alt: raw(options["ofac-alt"]) } : {}),
          },
        }
      : {}),
    ...(options.un !== undefined ? { un: { url: options["un-url"] ?? "", file: raw(options.un) } } : {}),
  });

  const out = resolve(ROOT, options.out ?? "apps/worker/data/sanctions");
  const snapshotPath = resolve(out, made.fileName);
  if (existsSync(snapshotPath))
    throw new Error(`${made.fileName} already exists in ${out}; a snapshot is never overwritten`);
  mkdirSync(out, { recursive: true });
  writeFileSync(snapshotPath, made.file, { flag: "wx" });
  writeFileAtomic(resolve(out, "manifest.json"), `${JSON.stringify(made.manifest, null, 2)}\n`);

  console.log(`Wrote ${made.fileName} and manifest.json to ${out}`);
  console.log(`  lists version   ${made.manifest.listsVersion}`);
  console.log(
    `  OFAC SDN        ${made.counts.ofac} entries (${made.counts.aircraftLeftOut} aircraft left out)`,
  );
  console.log(`  UN              ${made.counts.un} entries`);
  console.log(`  snapshot        ${made.file.length} bytes, SHA-256 ${made.manifest.snapshot.sha256}`);
  if (made.file.length > MAX_COMMITTED_BYTES)
    console.log("  The snapshot is over about 5 MB: do not commit it; build it on each machine instead.");
  console.log(`Set SANCTIONS_MANIFEST_FILE to ${resolve(out, "manifest.json")} for the worker.`);
  return Promise.resolve();
});
