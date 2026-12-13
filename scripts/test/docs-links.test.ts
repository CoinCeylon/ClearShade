import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { anchors, brokenLinks, externalLinks, isLocal, links, outcome, slug } from "../src/docs/links.js";
import { ROOT } from "../src/lib/env.js";

/* The link check of the README and the documents (#53). */

const targets = (markdown: string) => links(markdown).map((link) => link.target);

describe("slug", () => {
  it.each([
    ["Project status", "project-status"],
    ["How it works: one shipment", "how-it-works-one-shipment"],
    ["Why blockchain, and why Cardano and Midnight", "why-blockchain-and-why-cardano-and-midnight"],
    ["17. Open items to verify", "17-open-items-to-verify"],
    [
      "Saturday 12 December: harden and document (freeze at 20:00)",
      "saturday-12-december-harden-and-document-freeze-at-2000",
    ],
    ["6. `deposit` (tUSD-D)", "6-deposit-tusd-d"],
    ["**Bold** and *more*", "bold-and-more"],
    ["A [link](https://example.org/a-b) inside", "a-link-inside"],
    ["Under_score stays", "under_score-stays"],
    ["Two  spaces", "two--spaces"],
    ["Crème brûlée", "crème-brûlée"],
    ["With <b>HTML</b>", "with-html"],
  ])("turns the heading %j into #%s", (heading, expected) => {
    expect(slug(heading)).toBe(expected);
  });
});

describe("anchors", () => {
  it("offers one anchor per heading of every level", () => {
    expect([...anchors("# One\n\ntext\n\n## Two words\n###### Six\n####### Seven is not a heading")]).toEqual(
      ["one", "two-words", "six"],
    );
  });

  it("numbers a heading that repeats, as GitHub does", () => {
    expect([...anchors("## Notes\n## Notes\n## Notes")]).toEqual(["notes", "notes-1", "notes-2"]);
  });

  it("ignores a heading inside a code block, fenced with back quotes or tildes, also when indented", () => {
    expect([
      ...anchors("```\n# not this\n```\n~~~\n# nor this\n~~~\n   ```ini\n# nor this\n   ```\n# This"),
    ]).toEqual(["this"]);
  });

  it("does not let a line that opens a block close the one it is in", () => {
    expect([...anchors("```\n```js\n# still code\n```\n# After")]).toEqual(["after"]);
  });

  it("does not let a shorter fence close a longer one", () => {
    expect([...anchors("````\n```\n# still code\n````\n# After")]).toEqual(["after"]);
  });

  it("needs a space after the hashes and drops closing hashes", () => {
    expect([...anchors("#No\n## Yes ##")]).toEqual(["yes"]);
  });

  it("offers the id or name of an anchor element", () => {
    expect([...anchors('<a id="by-id"></a>\ntext <a name="by-name"></a>')]).toEqual(["by-id", "by-name"]);
  });
});

describe("links", () => {
  it("finds links and images with the line each is on", () => {
    expect(links("[a](one.md)\n\ntext ![alt](img/two.svg) and [b](three.md#part)")).toEqual([
      { target: "one.md", line: 1 },
      { target: "img/two.svg", line: 3 },
      { target: "three.md#part", line: 3 },
    ]);
  });

  it("reads a target with a title or in angle brackets, and a text that holds code or brackets", () => {
    expect(targets('[a](one.md "The title") [b](<two.md>) [`code`](three.md) [x [y] z](four.md)')).toEqual([
      "one.md",
      "two.md",
      "three.md",
      "four.md",
    ]);
  });

  it("finds a linked image: the image and the link around it", () => {
    expect(targets("[![CI](badge.svg)](ci.yml)")).toEqual(["ci.yml", "badge.svg"]);
    expect(targets("![CI](badge.svg)")).toEqual(["badge.svg"]);
  });

  it("finds reference definitions, HTML links and images, and addresses in angle brackets", () => {
    expect(
      targets(
        '[ref]: docs/a.md\n<a href="docs/b.md">b</a> <img src="c.png" alt="">\n<https://example.org/d>',
      ),
    ).toEqual(["docs/a.md", "docs/b.md", "c.png", "https://example.org/d"]);
  });

  it("does not search code: neither a block nor a span", () => {
    expect(
      targets("```md\n[a](one.md)\n```\nUse `[b](two.md)` and ``[c](three.md)``, then [d](four.md)."),
    ).toEqual(["four.md"]);
  });

  it("does not search a span of two back quotes that holds a single one", () => {
    expect(targets("Write ``a ` [b](two.md)`` to link, as in [d](four.md).")).toEqual(["four.md"]);
  });

  it("does not search the line that opens a code block", () => {
    expect(targets("```[a](one.md)\ncode\n```")).toEqual([]);
  });

  it("does not take plain brackets for a link", () => {
    expect(targets("An array [1] (see above) and a [note].")).toEqual([]);
  });
});

describe("brokenLinks", () => {
  const files = {
    "README.md": "# Top\n\n## Part two\n",
    "docs/GUIDE.md": "# Guide\n\n## Setup\n\n## Setup\n",
  };
  const exists = (path: string) =>
    ["LICENSE", "docs/images/a.svg", "docs", "scripts/a.ts", "OTHER.md"].includes(path);
  const check = (file: string, text: string) =>
    brokenLinks({ ...files, [file]: `${files[file as keyof typeof files] ?? ""}\n${text}` }, exists).map(
      ({ target, reason }) => `${target}: ${reason}`,
    );

  it.each([
    ["a file beside it", "README.md", "[x](LICENSE)"],
    ["a file below it", "README.md", "[x](docs/GUIDE.md) ![x](docs/images/a.svg)"],
    ["a folder", "README.md", "[x](docs/)"],
    ["a file above it", "docs/GUIDE.md", "[x](../README.md) [x](./images/a.svg) [x](images/../../LICENSE)"],
    ["a path from the repository root", "docs/GUIDE.md", "[x](/LICENSE)"],
    ["its own heading", "README.md", "[x](#part-two) [x](#top)"],
    ["a heading of another file", "README.md", "[x](docs/GUIDE.md#setup) [x](docs/GUIDE.md#setup-1)"],
    ["a line of a source file", "README.md", "[x](scripts/a.ts#L10)"],
    ["an encoded address", "README.md", "[x](docs/GUIDE.md#set%75p) [x](docs/GU%49DE.md)"],
    [
      "another site, a mail address or a protocol-relative address",
      "README.md",
      "[x](https://example.org/nope) [x](mailto:a@example.org) [x](//example.org/a)",
    ],
  ])("accepts a link to %s", (_, file, text) => {
    expect(check(file, text)).toEqual([]);
  });

  it.each([
    ["a file that is not there", "README.md", "[x](docs/NOPE.md)", "docs/NOPE.md: there is no docs/NOPE.md"],
    [
      "a file that is beside another file",
      "docs/GUIDE.md",
      "[x](LICENSE)",
      "LICENSE: there is no docs/LICENSE",
    ],
    [
      "a heading the file itself lacks",
      "README.md",
      "[x](#part-three)",
      "#part-three: README.md has no heading with the anchor #part-three",
    ],
    [
      "a heading another file lacks",
      "README.md",
      "[x](docs/GUIDE.md#setup-2)",
      "docs/GUIDE.md#setup-2: docs/GUIDE.md has no heading with the anchor #setup-2",
    ],
    [
      "a heading in other letter case",
      "README.md",
      "[x](#Part-two)",
      "#Part-two: README.md has no heading with the anchor #Part-two",
    ],
    [
      "a path out of the repository",
      "README.md",
      "[x](../LICENSE)",
      "../LICENSE: leads out of the repository",
    ],
    [
      "a path that climbs out and back",
      "docs/GUIDE.md",
      "[x](../../repo/LICENSE)",
      "../../repo/LICENSE: leads out of the repository",
    ],
    ["a broken encoding", "README.md", "[x](docs/%E0%A4%A.md)", "docs/%E0%A4%A.md: is not a valid address"],
    [
      "a heading of a Markdown file that was not read",
      "README.md",
      "[x](OTHER.md#part)",
      "OTHER.md#part: OTHER.md is not among the checked files, so its headings are unknown",
    ],
  ])("reports a link to %s", (_, file, text, expected) => {
    expect(check(file, text)).toEqual([expected]);
  });

  it("says where each broken link is", () => {
    expect(brokenLinks({ "docs/A.md": "fine\n\n[x](B.md)\n[y](#none)" }, () => false)).toEqual([
      { file: "docs/A.md", line: 3, target: "B.md", reason: "there is no docs/B.md" },
      {
        file: "docs/A.md",
        line: 4,
        target: "#none",
        reason: "docs/A.md has no heading with the anchor #none",
      },
    ]);
  });

  it("accepts a link to a Markdown file that exists but was not read, when it names no heading", () => {
    expect(check("README.md", "[x](OTHER.md)")).toEqual([]);
  });
});

describe("externalLinks", () => {
  it("lists each address once, without its fragment, with the files that use it, sorted", () => {
    expect(
      externalLinks({
        "b.md": "[x](https://example.org/b#part) and [y](https://example.org/a)",
        "a.md": "[z](https://example.org/b) [local](docs/a.md) [mail](mailto:a@example.org)",
      }),
    ).toEqual([
      { url: "https://example.org/a", files: ["b.md"] },
      { url: "https://example.org/b", files: ["a.md", "b.md"] },
    ]);
  });

  it("includes an address written out in the text, without the punctuation after it", () => {
    expect(
      externalLinks({
        "a.md": "See https://example.org/faucet, then (https://example.org/b). Or http://example.org/c.",
      }).map((entry) => entry.url),
    ).toEqual(["http://example.org/c", "https://example.org/b", "https://example.org/faucet"]);
  });

  it("leaves out addresses in code", () => {
    expect(externalLinks({ "a.md": "`https://example.org/a`\n```\nhttps://example.org/b\n```" })).toEqual([]);
  });
});

describe("isLocal", () => {
  it.each([
    "http://localhost:3000/verify",
    "http://bank-a.localhost:3101",
    "http://127.0.0.1:6300",
    "http://[::1]:80/",
  ])("says %s is on this machine", (url) => expect(isLocal(url)).toBe(true));
  it.each([
    "https://example.org/localhost",
    "https://localhost.example.org",
    "https://preprod.cardanoscan.io",
    "not an address",
  ])("says %s is not", (url) => expect(isLocal(url)).toBe(false));
});

describe("outcome", () => {
  it.each([
    [200, "ok"],
    [204, "ok"],
    [301, "ok"],
    [399, "ok"],
    [404, "broken"],
    [410, "broken"],
    [400, "unknown"],
    [401, "unknown"],
    [403, "unknown"],
    [429, "unknown"],
    [500, "unknown"],
    [503, "unknown"],
    [199, "unknown"],
  ])("reads HTTP %i as %s", (status, expected) => {
    expect(outcome(status)).toBe(expected);
  });
});

describe("the committed documents", () => {
  const paths = [
    "README.md",
    "SECURITY.md",
    "contracts/cardano/README.md",
    "docs/ADOPTION.md",
    "docs/API.md",
    "docs/BUILD-PLAN.md",
    "docs/CONTRACTS.md",
    "docs/DESIGN.md",
    "docs/RUN.md",
    "docs/SETUP.md",
  ];
  const files = Object.fromEntries(paths.map((path) => [path, readFileSync(resolve(ROOT, path), "utf8")]));

  it("have no broken link between them", () => {
    expect(brokenLinks(files, (path) => existsSync(resolve(ROOT, path)))).toEqual([]);
  });

  it("are really searched: the README's contents list is found and each entry has its heading", () => {
    const readme = files["README.md"] ?? "";
    const own = targets(readme).filter((target) => target.startsWith("#"));
    expect(own.length).toBeGreaterThanOrEqual(14);
    expect(own).toContain("#demo-on-the-test-networks");
    expect(anchors(readme).has("demo-on-the-test-networks")).toBe(true);
  });
});
