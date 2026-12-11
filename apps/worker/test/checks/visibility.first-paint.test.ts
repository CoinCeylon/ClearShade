/**
 * The first pages painted in a process, and the files that are read while painting.
 *
 * pdf.js keeps some things for the life of the process: how much it prints, and a notice it gives only
 * once. A test that comes after other paintings cannot see either. So these are in a file of their own,
 * where nothing has been read or painted before the first test.
 */
import {
  beginText,
  endText,
  moveText,
  PDFDocument,
  PDFHexString,
  PDFName,
  setFontAndSize,
  showText,
} from "pdf-lib";
import fs from "node:fs";
import { resolve, sep } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { PDF_OPTIONS } from "../../src/checks/text-layer.js";
import { PAINT_OPTIONS, STANDARD_FONTS } from "../../src/checks/visibility.js";
import { pdf } from "./extraction-fixtures.js";
import { analyseUnhurried as analysePageVisibility, SLOW_MACHINE_MS } from "./slow-machine.js";

// The first page painted in a process is the dearest one, and the CI runner is slow: see slow-machine.ts.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS, hookTimeout: SLOW_MACHINE_MS });

/** Every file read through `fs.promises.readFile` while `work` runs: how pdf.js reads a file in Node. */
async function filesReadDuring(work: () => Promise<unknown>): Promise<string[]> {
  const paths: string[] = [];
  const real = fs.promises.readFile.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, "readFile").mockImplementation(((path: unknown, ...rest: unknown[]) => {
    paths.push(String(path));
    return (real as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as never);
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return paths;
}

/** One page of text in a font that is not in the file and is called `baseFont`. */
async function pageInFontNamed(baseFont: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([400, 300]);
  const font = doc.context.register(
    doc.context.obj({ Type: "Font", Subtype: "Type1", BaseFont: PDFName.of(baseFont) }),
  );
  page.node.setFontDictionary(PDFName.of("F1"), font);
  page.pushOperators(
    beginText(),
    setFontAndSize("F1", 11),
    moveText(20, 200),
    showText(
      PDFHexString.of(Buffer.from("A line with enough text on it to count", "latin1").toString("hex")),
    ),
    endText(),
  );
  return doc.save({ useObjectStreams: false });
}

const FOLDER = resolve(STANDARD_FONTS) + sep;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the first page painted in a process", () => {
  it("prints nothing: neither for a file whose fonts are not in it, nor for a damaged one", async () => {
    const printed: unknown[][] = [];
    for (const method of ["log", "warn", "info", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void printed.push(args));
    const damaged = pdf("invoice.pdf").slice();
    damaged.fill(0x20, damaged.length - 400);
    const items = await analysePageVisibility(pdf("invoice.pdf"), 1);
    await analysePageVisibility(damaged, 1).catch(() => undefined);
    expect(items.length).toBeGreaterThan(0);
    expect(printed).toEqual([]);
  });
});

describe("the files read while a page is painted", () => {
  it("the fonts come from the folder that is part of pdf.js", () => {
    expect(PAINT_OPTIONS).toEqual({ ...PDF_OPTIONS, standardFontDataUrl: STANDARD_FONTS });
    expect(STANDARD_FONTS.endsWith("/node_modules/pdfjs-dist/standard_fonts/")).toBe(true);
    expect(fs.existsSync(`${STANDARD_FONTS}LiberationSans-Regular.ttf`)).toBe(true);
    const owner = JSON.parse(fs.readFileSync(resolve(STANDARD_FONTS, "..", "package.json"), "utf8")) as {
      name: string;
      version: string;
    };
    expect(owner).toMatchObject({ name: "pdfjs-dist", version: "6.5.438" });
  });

  it("a document in the standard fonts is painted with the fonts of that folder, and reads nothing else", async () => {
    const read = await filesReadDuring(() => analysePageVisibility(pdf("invoice.pdf"), 1));
    expect(read.length).toBeGreaterThan(0);
    for (const path of read) expect(resolve(path).startsWith(FOLDER), path).toBe(true);
    expect(read).toContain(`${STANDARD_FONTS}LiberationSans-Regular.ttf`);
  });

  it.each([
    "../../../../package.json",
    "Helvetica/../../../package.json",
    "LiberationSans-Regular.ttf/../../package.json",
    "/etc/hosts",
    "..\\..\\..\\package.json",
    "file:///etc/hosts",
    "https://fonts.example/font.ttf",
  ])("a font that calls itself %s makes no file be read outside that folder", async (name) => {
    const fetched: unknown[] = [];
    vi.stubGlobal("fetch", (...args: unknown[]) => {
      fetched.push(args);
      return Promise.reject(new Error("the network is disabled"));
    });
    const bytes = await pageInFontNamed(name);
    let items: Awaited<ReturnType<typeof analysePageVisibility>> = [];
    const read = await filesReadDuring(async () => {
      items = await analysePageVisibility(bytes, 1);
    });
    vi.unstubAllGlobals();
    for (const path of read) expect(resolve(path).startsWith(FOLDER), path).toBe(true);
    expect(fetched).toEqual([]);
    // The text is still there to be judged, whatever the font is called.
    expect(items.map((item) => item.text).filter((text) => text.trim() !== "")).toEqual([
      "A line with enough text on it to count",
    ]);
  });
});
