import { describe, expect, it } from "vitest";

import { byText, cell, fillGenerated, generatedBlocks, table } from "../src/docs/markers.js";

const document = [
  "# Title",
  "",
  "Written by hand.",
  "",
  "<!-- BEGIN GENERATED: first -->",
  "old first",
  "<!-- END GENERATED: first -->",
  "",
  "Between the blocks.",
  "",
  "<!-- BEGIN GENERATED: second-2 -->",
  "<!-- END GENERATED: second-2 -->",
  "",
  "After the blocks.",
  "",
].join("\n");

describe("generated blocks", () => {
  it("lists the blocks a document asks for, in order", () => {
    expect(generatedBlocks(document)).toEqual(["first", "second-2"]);
    expect(generatedBlocks("No blocks here.")).toEqual([]);
  });

  it("replaces what is between the markers and leaves the rest as it was", () => {
    expect(fillGenerated(document, { first: "new first\n", "second-2": "\nline 1\n\nline 2" })).toBe(
      [
        "# Title",
        "",
        "Written by hand.",
        "",
        "<!-- BEGIN GENERATED: first -->",
        "",
        "new first",
        "",
        "<!-- END GENERATED: first -->",
        "",
        "Between the blocks.",
        "",
        "<!-- BEGIN GENERATED: second-2 -->",
        "",
        "line 1",
        "",
        "line 2",
        "",
        "<!-- END GENERATED: second-2 -->",
        "",
        "After the blocks.",
        "",
      ].join("\n"),
    );
  });

  it("gives the same document when it is filled a second time", () => {
    const blocks = { first: "new first", "second-2": "line 1\n\nline 2" };
    const once = fillGenerated(document, blocks);
    expect(fillGenerated(once, blocks)).toBe(once);
  });

  it("keeps a dollar sign in the content as it is", () => {
    const filled = fillGenerated(document, { first: "US$10 $& $1", "second-2": "x" });
    expect(filled).toContain("\nUS$10 $& $1\n");
  });

  it("refuses a block without its END marker", () => {
    const open = "<!-- BEGIN GENERATED: first -->\ntext\n";
    expect(() => fillGenerated(open, { first: "x" })).toThrow('"first" has no matching END marker');
  });

  it("refuses a block closed by another block's END marker", () => {
    const crossed = "<!-- BEGIN GENERATED: first -->\ntext\n<!-- END GENERATED: second -->\n";
    expect(() => fillGenerated(crossed, { first: "x" })).toThrow('"first" has no matching END marker');
  });

  it("refuses a block that appears twice", () => {
    const twice = `${document}\n<!-- BEGIN GENERATED: first -->\n<!-- END GENERATED: first -->\n`;
    expect(() => fillGenerated(twice, { first: "x", "second-2": "y" })).toThrow('"first" appears twice');
  });

  it("refuses a block the generator does not make", () => {
    expect(() => fillGenerated(document, { first: "x" })).toThrow('asks for a block "second-2"');
  });

  it("refuses generated content the document has no markers for", () => {
    expect(() => fillGenerated(document, { first: "x", "second-2": "y", third: "z" })).toThrow(
      'no markers for the generated block "third"',
    );
  });
});

describe("tables", () => {
  it("puts a cell on one line and escapes the cell separator", () => {
    expect(cell("  two\nlines  and a | bar ")).toBe("two lines and a \\| bar");
  });

  it("renders a header, a rule and the rows", () => {
    expect(
      table(
        ["A", "B"],
        [
          ["1", "2"],
          ["3", "4"],
        ],
      ),
    ).toBe("| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |");
  });

  it("refuses a row with the wrong number of cells", () => {
    expect(() => table(["A", "B"], [["1"]])).toThrow("A table row has 1 cells; the header has 2.");
  });
});

describe("byText", () => {
  it("orders by code unit, so capitals come before small letters on every machine", () => {
    expect(["b", "a", "B", "_", "a"].sort(byText)).toEqual(["B", "_", "a", "a", "b"]);
    expect(byText("a", "a")).toBe(0);
  });
});
