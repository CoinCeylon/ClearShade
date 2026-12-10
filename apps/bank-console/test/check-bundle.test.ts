// @vitest-environment node
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// @ts-expect-error A plain script with JSDoc types; it is checked by its own `// @ts-check`.
import * as script from "../scripts/check-bundle.mjs";

const { checkBundle, NONCE_PLACEHOLDER, problemsIn } = script as {
  checkBundle: (directory: string) => { file: string; what: string }[];
  NONCE_PLACEHOLDER: string;
  problemsIn: (name: string, text: string) => string[];
};

const PAGE = `<!doctype html><html><head><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}" /><script type="module" crossorigin src="/assets/index.js"></script><link rel="stylesheet" href="/assets/index.css"></head><body><div id="root"></div></body></html>`;

describe("check-bundle", () => {
  it("uses the placeholder that the node replaces", () => {
    expect(NONCE_PLACEHOLDER).toBe(CSP_NONCE_PLACEHOLDER);
  });

  it("reports the test wallet once for a file that holds both of its names", () => {
    expect(problemsIn("assets/index.js", "cardano.e2etest;window.__e2eCip30")).toEqual([
      "the end-to-end test wallet",
    ]);
  });

  it("accepts a page and code that reach only their own node", () => {
    expect(problemsIn("index.html", PAGE)).toEqual([]);
    expect(
      problemsIn(
        "assets/index.js",
        'fetch("/api/config");const ns="http://www.w3.org/2000/svg";throw Error("https://react.dev/errors/418")',
      ),
    ).toEqual([]);
  });

  it.each([
    ["a platform API path", "assets/index.js", 'fetch("/v1/titles")', /platform API path/],
    [
      "the platform's address",
      "assets/index.js",
      'const api="http://127.0.0.1:4000"',
      /another host \(127\.0\.0\.1\)/,
    ],
    [
      "any other host",
      "assets/index.js",
      'new Image().src="https://collector.example/p"',
      /collector\.example/,
    ],
    [
      "a host that only ends like an allowed one",
      "assets/index.js",
      '"https://evilreact.dev/x"',
      /evilreact\.dev/,
    ],
    ["a subdomain of an allowed one", "assets/index.js", '"https://cdn.github.com/x.js"', /cdn\.github\.com/],
    [
      "a font from another site",
      "assets/index.css",
      "@font-face{src:url(https://fonts.example/a.woff2)}",
      /fonts\.example/,
    ],
    [
      "an inline script",
      "index.html",
      PAGE.replace("</body>", "<script>window.x=1</script></body>"),
      /inline <script>/,
    ],
    [
      "an inline style",
      "index.html",
      PAGE.replace("</head>", "<style>body{}</style></head>"),
      /inline <style>/,
    ],
    ["an inline handler", "index.html", PAGE.replace("<body>", '<body onload="x()">'), /event handler/],
    ["a style attribute", "index.html", PAGE.replace("<body>", '<body style="margin:0">'), /style attribute/],
    ["a page with no nonce to replace", "index.html", PAGE.replace(CSP_NONCE_PLACEHOLDER, ""), /no nonce/],
    [
      "the test wallet's name",
      "assets/index.js",
      "window.cardano.e2etest.enable()",
      /end-to-end test wallet/,
    ],
    [
      "the test wallet's bridge",
      "assets/index.js",
      'window["__e2eCip30"]("signTx",[])',
      /end-to-end test wallet/,
    ],
    [
      "the test wallet in the page",
      "index.html",
      PAGE.replace("</body>", "<!-- e2etest --></body>"),
      /end-to-end test wallet/,
    ],
  ])("finds %s", (_, name, text, what) => {
    expect(problemsIn(name, text).join("; ")).toMatch(what);
  });

  describe("on a folder", () => {
    let dist: string;
    beforeAll(async () => {
      dist = await mkdtemp(join(tmpdir(), "console-bundle-"));
      await mkdir(join(dist, "assets"));
      await writeFile(join(dist, "index.html"), PAGE);
      await writeFile(join(dist, "assets", "index.js"), 'fetch("/api/config")');
      await writeFile(join(dist, "assets", "font.woff2"), "https://not-text.example binary, not read");
    });
    afterAll(() => rm(dist, { recursive: true, force: true }));

    it("passes a clean build, then names the file that breaks the rule", async () => {
      expect(checkBundle(dist)).toEqual([]);

      await writeFile(join(dist, "assets", "chunk.js"), 'fetch("https://platform.example/v1/titles")');
      expect(checkBundle(dist)).toEqual([
        { file: join("assets", "chunk.js"), what: "a platform API path (/v1/)" },
        { file: join("assets", "chunk.js"), what: "a web address on another host (platform.example)" },
      ]);
    });
  });
});

describe("the console's entry module", () => {
  // zod tries `new Function` when an object schema is built, which the node's policy reports as a
  // violation. The switch that stops it must run before any module that builds a schema.
  it("turns off zod's use of eval before anything else is loaded", () => {
    const entry = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
    expect(entry.match(/^import .*$/m)?.[0]).toBe('import "./no-eval";');
    expect(readFileSync(new URL("../src/no-eval.ts", import.meta.url), "utf8")).toContain(
      "z.config({ jitless: true });",
    );
  });
});
