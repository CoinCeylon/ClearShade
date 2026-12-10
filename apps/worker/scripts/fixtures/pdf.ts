/**
 * Building the fixture PDFs (issue #41, step 10). Deterministic: the same call gives the same bytes on
 * every machine, so the committed files can be compared with what the generator writes. Nothing here
 * reads a clock, a system font or a random source.
 */
import { PDFDocument, rgb, StandardFonts, type Color, type PDFFont, type PDFPage } from "pdf-lib";

import { pngOf, scanImage } from "./bitmap.js";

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
