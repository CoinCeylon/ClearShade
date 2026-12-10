/*
 * pnpm docs:links [--external]
 *
 * Checks every link in the repository's Markdown files (#53): a link to a file must find the file,
 * and a link to a heading must find the heading. It fails if one does not. CI runs it.
 *
 * With --external it also requests every address on another site. That needs the network, so CI
 * does not do it. A page that does not exist fails the check. A site that refuses a script, or
 * does not answer, is listed for a person to open in a browser.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { brokenLinks, externalLinks, isLocal, outcome, type Outcome } from "./docs/links.js";
import { cliOptions, ROOT, run } from "./lib/env.js";

// Folders that hold other people's files or build output. `.github` is the one dot folder read.
const SKIPPED = new Set(["node_modules", "dist", "build", "coverage"]);

/** Every Markdown file of the repository, by its path from the root, with its text. */
function markdownFiles(folder = ""): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(resolve(ROOT, folder), { withFileTypes: true })) {
    const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIPPED.has(entry.name) || (entry.name.startsWith(".") && entry.name !== ".github")) continue;
      Object.assign(files, markdownFiles(path));
    } else if (entry.name.endsWith(".md")) files[path] = readFileSync(join(ROOT, path), "utf8");
  }
  return files;
}

async function request(url: string): Promise<{ result: Outcome; detail: string }> {
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(20_000),
      headers: { "user-agent": "clearshade-docs-links", accept: "text/html,*/*" },
    });
    await response.body?.cancel();
    return { result: outcome(response.status), detail: `HTTP ${response.status}` };
  } catch (error) {
    return { result: "unknown", detail: error instanceof Error ? error.message : "no answer" };
  }
}

async function main(): Promise<void> {
  const options = cliOptions({ external: { type: "boolean" } });
  const files = markdownFiles();
  const problems = brokenLinks(files, (path) => existsSync(resolve(ROOT, path)));
  for (const { file, line, target, reason } of problems)
    console.error(`${file}:${line}  ${target}  ${reason}`);
  console.log(`${Object.keys(files).length} Markdown files, ${problems.length} broken links between them.`);
  if (problems.length > 0) process.exitCode = 1;
  if (!options.external) return;

  const external = externalLinks(files).filter(({ url }) => !isLocal(url));
  const counts: Record<Outcome, number> = { ok: 0, broken: 0, unknown: 0 };
  // A few at a time: enough to finish soon, few enough not to look like an attack.
  for (let start = 0; start < external.length; start += 4)
    await Promise.all(
      external.slice(start, start + 4).map(async ({ url, files: users }) => {
        const { result, detail } = await request(url);
        counts[result] += 1;
        if (result === "broken") console.error(`BROKEN  ${url}  ${detail}  (${users.join(", ")})`);
        if (result === "unknown") console.log(`OPEN IN A BROWSER  ${url}  ${detail}  (${users.join(", ")})`);
      }),
    );
  console.log(
    `${external.length} addresses on other sites: ${counts.ok} answer, ${counts.broken} do not exist, ${counts.unknown} to open in a browser.`,
  );
  if (counts.broken > 0) process.exitCode = 1;
}

run(main);
