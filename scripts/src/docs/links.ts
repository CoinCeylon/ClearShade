/*
 * The link check for the README and the documents (#53).
 *
 * It follows every link a Markdown file makes to another file of the repository and to a heading,
 * and reports the ones that lead nowhere. Links to other sites are only collected here; opening
 * them needs the network, which the caller decides about.
 */

export type Link = {
  /** What stands between the brackets of the link, as written. */
  target: string;
  /** The line it is on, counted from 1. */
  line: number;
};

export type Problem = { file: string; line: number; target: string; reason: string };

/** The lines of a document, with every line of a fenced code block, fences included, made empty. */
function outsideCodeBlocks(markdown: string): string[] {
  let fence: string | null = null;
  return markdown.split("\n").map((line) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== null) {
      // A fence closes with the same character, at least as long as the one that opened it.
      if (mark?.startsWith(fence) && line.trim() === mark) fence = null;
      return "";
    }
    if (mark) fence = mark;
    return mark ? "" : line;
  });
}

/** The same lines with inline code blanked as well, so that only prose is left to search. */
function prose(markdown: string): string[] {
  return outsideCodeBlocks(markdown).map((line) =>
    line.replace(/(`+)(.+?)\1/g, (span) => " ".repeat(span.length)),
  );
}

/**
 * The anchor GitHub gives a heading: lower case, punctuation dropped, spaces to hyphens. The
 * formatting inside the heading does not count, only its text.
 */
export function slug(heading: string): string {
  return heading
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replaceAll(" ", "-");
}

/** Every anchor a document offers. A heading that repeats gets `-1`, `-2` and so on, as on GitHub. */
export function anchors(markdown: string): Set<string> {
  const found = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of outsideCodeBlocks(markdown)) {
    // The heading keeps its inline code here: the code's text is part of the anchor.
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line)?.[1];
    if (heading !== undefined) {
      const base = slug(heading);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      found.add(count === 0 ? base : `${base}-${count}`);
    }
    for (const match of line.matchAll(/<a\s[^>]*\b(?:id|name)="([^"]+)"/g)) found.add(match[1] ?? "");
  }
  return found;
}

/** The links and images of a document, in order. Code is not searched. */
export function links(markdown: string): Link[] {
  const found: Link[] = [];
  prose(markdown).forEach((line, index) => {
    const add = (target: string | undefined) => {
      if (target) found.push({ target, line: index + 1 });
    };
    // [text](target) and ![alt](target "title"). The text may hold one level of brackets. The
    // lookahead tries every position, so the image inside a linked image is found as well.
    for (const match of line.matchAll(
      /(?=\[(?:[^\][]|\[[^\][]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\))/g,
    ))
      add(match[1]);
    // [name]: target, the definition of a reference link.
    add(/^\s{0,3}\[[^\]]+\]:\s+<?([^\s>]+)>?/.exec(line)?.[1]);
    for (const match of line.matchAll(/<(?:a|img)\s[^>]*\b(?:href|src)="([^"]+)"/g)) add(match[1]);
    for (const match of line.matchAll(/<(https?:\/\/[^>\s]+)>/g)) add(match[1]);
  });
  return found;
}

const isExternal = (target: string) => /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");

/** Joins a link's path to the folder of the file it is in. Null when it leaves the repository. */
function resolvePath(file: string, path: string): string | null {
  const parts = path.startsWith("/") ? [] : file.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

/**
 * The links between files of the repository that lead nowhere. `files` maps each Markdown file to
 * check, by its path from the repository root, to its text; `exists` answers for any other path.
 */
export function brokenLinks(files: Record<string, string>, exists: (path: string) => boolean): Problem[] {
  const anchorsOf = new Map<string, Set<string>>();
  const problems: Problem[] = [];
  for (const [file, text] of Object.entries(files))
    for (const { target, line } of links(text)) {
      if (isExternal(target)) continue;
      const problem = (reason: string) => problems.push({ file, line, target, reason });
      const cut = target.indexOf("#");
      let path: string;
      let fragment: string;
      try {
        path = decodeURIComponent(cut === -1 ? target : target.slice(0, cut));
        fragment = decodeURIComponent(cut === -1 ? "" : target.slice(cut + 1));
      } catch {
        problem("is not a valid address");
        continue;
      }
      const resolved = path === "" ? file : resolvePath(file, path);
      if (resolved === null) {
        problem("leads out of the repository");
        continue;
      }
      const text = files[resolved];
      if (text === undefined) {
        if (!exists(resolved)) problem(`there is no ${resolved}`);
        // A heading can only be checked in a file that was read. `file.ts#L10` is left alone.
        else if (fragment !== "" && resolved.endsWith(".md"))
          problem(`${resolved} is not among the checked files, so its headings are unknown`);
        continue;
      }
      if (fragment === "") continue;
      let known = anchorsOf.get(resolved);
      if (!known) anchorsOf.set(resolved, (known = anchors(text)));
      if (!known.has(fragment)) problem(`${resolved} has no heading with the anchor #${fragment}`);
    }
  return problems;
}

/** Every address on another site, each once, with the files that use it. Sorted by address. */
export function externalLinks(files: Record<string, string>): { url: string; files: string[] }[] {
  const users = new Map<string, Set<string>>();
  for (const [file, text] of Object.entries(files)) {
    const urls = links(text)
      .map((link) => link.target)
      .filter((target) => /^https?:\/\//i.test(target));
    // An address written out in the text without link syntax is followed by readers as well.
    for (const line of prose(text))
      for (const match of line.matchAll(/https?:\/\/[^\s<>)\]"']+/g))
        urls.push(match[0].replace(/[.,;:]+$/, ""));
    for (const url of urls) {
      const withoutFragment = url.split("#")[0] ?? url;
      const set = users.get(withoutFragment) ?? new Set<string>();
      users.set(withoutFragment, set.add(file));
    }
  }
  return [...users.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([url, set]) => ({ url, files: [...set].sort() }));
}

export type Outcome = "ok" | "broken" | "unknown";

/**
 * What an answer says about a link. Only "the page does not exist" counts as broken. A site that
 * refuses a script (401, 403, 429) or fails on its side (5xx) may still serve a person, so it is
 * reported as unknown and left for a browser.
 */
export function outcome(status: number): Outcome {
  if (status >= 200 && status < 400) return "ok";
  if (status === 404 || status === 410) return "broken";
  return "unknown";
}

/** True for an address on this machine, which says nothing about a reader's machine. */
export function isLocal(url: string): boolean {
  const host = URL.canParse(url) ? new URL(url).hostname : "";
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";
}
