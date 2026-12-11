/**
 * Building the fixture PDFs (issue #41, step 10). Deterministic: the same call gives the same bytes on
 * every machine, so the committed files can be compared with what the generator writes. Nothing here
 * reads a clock, a system font or a random source.
 */
import {
  PDFDocument,
  rgb,
  setTextRenderingMode,
  StandardFonts,
  TextRenderingMode,
  type Color,
  type PDFFont,
  type PDFPage,
} from "pdf-lib";

import { pngOf, SCAN, SCAN_GLYPH_HEIGHT, scanImage, scanLineTop } from "./bitmap.js";

/** A4 in points. */
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;
export const MARGIN = 56;
const TEXT_SIZE = 11;
const TITLE_SIZE = 15;
const LINE_HEIGHT = 20;

/** The date written into every fixture as its creation date. Fixed, so the bytes never change. */
const FIXTURE_DATE = new Date("2026-12-01T00:00:00.000Z");

/** One run of text. Placed on the next line of the page unless `x` and `y` are given (in points). */
export type Run = {
  text: string;
  size?: number;
  /** Grey level of the ink, 0 (black, the default) to 1 (white). */
  grey?: number;
  x?: number;
  y?: number;
};
export type Line = string | Run;
/** A page of text lines; the first line is set as a title. */
export type TextPage = { lines: readonly Line[] };

async function newDocument(title: string): Promise<{ doc: PDFDocument; font: PDFFont }> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(title);
  doc.setProducer("ClearShade fixture generator");
  doc.setCreator("ClearShade fixture generator");
  doc.setCreationDate(FIXTURE_DATE);
  doc.setModificationDate(FIXTURE_DATE);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  return { doc, font };
}

const ink = (grey = 0): Color => rgb(grey, grey, grey);

function drawLines(page: PDFPage, font: PDFFont, lines: readonly Line[]): void {
  let y = PAGE_HEIGHT - MARGIN - TITLE_SIZE;
  lines.forEach((line, index) => {
    const run: Run = typeof line === "string" ? { text: line } : line;
    const size = run.size ?? (index === 0 ? TITLE_SIZE : TEXT_SIZE);
    if (run.x !== undefined && run.y !== undefined) {
      page.drawText(run.text, { x: run.x, y: run.y, size, font, color: ink(run.grey) });
      return;
    }
    page.drawText(run.text, { x: MARGIN, y, size, font, color: ink(run.grey) });
    y -= index === 0 ? LINE_HEIGHT * 1.5 : LINE_HEIGHT;
  });
}

/** A PDF with a text layer: one page per entry, each line drawn as text in Helvetica. */
export async function textPdf(title: string, pages: readonly TextPage[]): Promise<Uint8Array> {
  const { doc, font } = await newDocument(title);
  for (const { lines } of pages) drawLines(doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]), font, lines);
  return doc.save({ useObjectStreams: false });
}

/**
 * A PDF as a scanner makes it: each page is one picture of the lines and there is no text at all.
 * The picture is drawn with a small bitmap typeface kept in this folder, in capital letters.
 */
export async function scannedPdf(title: string, pages: readonly (readonly string[])[]): Promise<Uint8Array> {
  const { doc } = await newDocument(title);
  for (const lines of pages) {
    const image = scanImage(lines);
    const png = await doc.embedPng(pngOf(image));
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    page.drawImage(png, { x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT });
  }
  return doc.save({ useObjectStreams: false });
}

/** The share of Helvetica's size that its capital letters reach above the baseline. */
const CAP_HEIGHT = 0.718;

/**
 * A scan that was run through text recognition (issue #60): each page is a picture of the lines, as in
 * `scannedPdf`, with the same words laid over it as text in the invisible rendering mode. A reader sees
 * the picture; the text layer holds the words. Each line of text sits on its line of the picture and is
 * as tall as the picture's letters; it is not stretched to the picture's width.
 */
export async function ocrScannedPdf(
  title: string,
  pages: readonly (readonly string[])[],
): Promise<Uint8Array> {
  const { doc, font } = await newDocument(title);
  const pointsPerPixel = PAGE_WIDTH / SCAN.width;
  const size = (SCAN_GLYPH_HEIGHT * pointsPerPixel) / CAP_HEIGHT;
  for (const lines of pages) {
    const png = await doc.embedPng(pngOf(scanImage(lines)));
    const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
    page.drawImage(png, { x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT });
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
    lines.forEach((line, row) => {
      // The baseline is the bottom edge of the picture's letters on this line.
      const baseline = PAGE_HEIGHT - (scanLineTop(row) + SCAN_GLYPH_HEIGHT) * pointsPerPixel;
      page.drawText(line.toUpperCase(), {
        x: SCAN.left * pointsPerPixel,
        y: baseline,
        size,
        font,
        color: ink(),
      });
    });
    page.pushOperators(setTextRenderingMode(TextRenderingMode.Fill));
  }
  return doc.save({ useObjectStreams: false });
}
