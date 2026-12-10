/**
 * Which text of a PDF page a reader can actually see (issue #60; DESIGN §10.1 step 3 and §10.3).
 *
 * Grounding (#41) accepts any quote that is in the page's text layer. Text can be in that layer and
 * still be invisible on the page: white on white, in the colour of what is behind it, painted over,
 * too small to read, or drawn outside the page. This module renders the page and says, for each run of
 * text, whether it left ink a reader could see. A value quoted only from text that did not is no longer
 * grounded.
 *
 * The PDF is an uploaded file: hostile input. It is parsed and painted, nothing more: the pdf.js options
 * of the text layer (no script, no network), and a limit on pages and on processor time. The thresholds
 * are heuristics. Calling visible text invisible only sends a field to a person; it never makes a check
 * pass or fail.
 *
 * Which letters are painted. Text in a font that the PDF carries is drawn from the PDF's own font data.
 * Text in one of the fourteen standard fonts (Helvetica, Times, Courier and so on), which a PDF may name
 * without carrying, is drawn from the font files that come with the pinned pdf.js: the same files on
 * every machine. Text in some other font that the PDF names and does not carry is drawn with whatever
 * font the machine offers, and so depends on the machine: on one with no fonts installed such text
 * leaves no ink and is taken for hidden.
 *
 * Known limits. A run is judged by the ink in a band through the middle of its letters, and this cannot
 * tell whose ink it is. So hidden text is found where that band is clear paper: in a margin, at the
 * foot of a page, in a gap, or in the place of a line of a paragraph. It is NOT found where it is
 * printed over visible text, nor where it is squeezed in between two lines that are already as close as
 * lines are set: between lines 1.2 em apart, a white line was measured to be found only when it sat
 * within about 0.6 to 0.66 em above the lower one, and to count as visible anywhere else. Telling such
 * text apart needs each run's own colour, which this does not read. Likewise text under a photograph or
 * a pattern counts as visible, and so does text recognised from a scan and laid over it invisibly,
 * whether or not it says what the scan shows. In the other direction, a run with nothing in that band
 * (underscores alone) is taken for hidden.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { getDocument, Util } from "pdfjs-dist/legacy/build/pdf.mjs";

import { contrastRatio, type Rgb } from "./contrast.js";
import { PDF_OPTIONS, WITHHELD_MARK } from "./text-layer.js";

/**
 * The folder of the pinned pdf.js that holds its files for the fourteen standard fonts, with the slash
 * pdf.js asks for at the end. pdf.js reads one of a fixed set of file names from it, chosen by the
 * standard font's name: nothing a document says becomes part of a path.
 */
export const STANDARD_FONTS = `${join(
  dirname(createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs")),
  "..",
  "..",
  "standard_fonts",
)}/`;

/** What pdf.js is told when a page is painted: the options of the text layer, and where the standard fonts are. */
export const PAINT_OPTIONS = { ...PDF_OPTIONS, standardFontDataUrl: STANDARD_FONTS } as const;

/** Why a run of text is not visible. */
export type InvisibleReason = "no_ink" | "tiny" | "off_page";

/** One run of text of a page, in the order of the text layer. `index` counts every run, empty or not. */
export type ItemVisibility = {
  index: number;
  text: string;
  visible: boolean;
  reason?: InvisibleReason;
};

/** The thresholds. Heuristics, kept in one place so that configuration can replace them. */
export type VisibilityConfig = {
  /** Text smaller than this many points is not readable. */
  minVisibleFontPt: number;
  /** A run is drawn off the page when more than this share of its box is outside the page. */
  maxOutsideFraction: number;
  /** A run has ink when at least this share of the pixels in its band differ from the band's main colour. */
  minInkFraction: number;
  /** A pixel differs from the main colour when their WCAG contrast ratio is at least this. */
  minContrast: number;
  /**
   * The part of a line that is looked at for a run's ink: from this far above the baseline to that far
   * above it, in ems. A band through the middle of the letters, and not the whole height of the line:
   * the whole height takes in the accents and the tails of the lines above and below, and a hidden line
   * set close to visible ones would then be seen as having their ink.
   */
  inkBandBottomEm: number;
  inkBandTopEm: number;
  /** Pixels per point when the page is painted. */
  scale: number;
  /**
   * At most this many pages of one document are painted. Counted by whoever chooses the pages
   * (`ground.ts`), not here: this module looks at one page at a time.
   */
  maxPages: number;
  /**
   * One page may use about this much processor time, in milliseconds. See `readPageVisibility` for
   * what the limit does, and for what it does not stop.
   */
  pageBudgetMs: number;
};

export const DEFAULT_VISIBILITY: VisibilityConfig = {
  minVisibleFontPt: 2,
  maxOutsideFraction: 0.5,
  minInkFraction: 0.02,
  minContrast: 1.5,
  inkBandBottomEm: 0.1,
  inkBandTopEm: 0.5,
  scale: 2,
  maxPages: 20,
  pageBudgetMs: 2000,
};

/** A box in canvas pixels: left, top, right, bottom. Right and bottom are not part of it. */
export type Box = readonly [left: number, top: number, right: number, bottom: number];

/** A 2-D transform as pdf.js writes it: [a, b, c, d, e, f]. */
export type Matrix = readonly [number, number, number, number, number, number];

/**
 * The box a run of text covers on the canvas: from its descent below the baseline to its ascent above
 * it, along its width. `matrix` is the run's transform under the viewport's; `width` is the run's width
 * in points. For rotated text this is the upright box around the slanted one.
 */
export function itemBox(matrix: Matrix, width: number, scale: number, ascent: number, descent: number): Box {
  const [a, b, c, d, e, f] = matrix;
  const along = Math.hypot(a, b);
  const up = Math.hypot(c, d);
  if (along === 0 || up === 0) return [e, f, e, f];
  // Unit steps along the baseline and up from it, and the run's length in pixels.
  const ux = a / along;
  const uy = b / along;
  const vx = c / up;
  const vy = d / up;
  const length = width * scale;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [s, t] of [
    [0, descent * up],
    [length, descent * up],
    [0, ascent * up],
    [length, ascent * up],
  ] as const) {
    xs.push(e + ux * s + vx * t);
    ys.push(f + uy * s + vy * t);
  }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The font size of a run in points: the length its transform gives one unit along the baseline. */
export function fontSizeOf(itemTransform: readonly number[]): number {
  return Math.hypot(itemTransform[0] ?? 0, itemTransform[1] ?? 0);
}

/** The share of a box that lies outside a canvas of this size: 0 when all of it is on the page. */
export function outsideFraction(box: Box, width: number, height: number): number {
  const [left, top, right, bottom] = box;
  const area = (right - left) * (bottom - top);
  if (!(area > 0)) return 0;
  const inside =
    Math.max(0, Math.min(right, width) - Math.max(left, 0)) *
    Math.max(0, Math.min(bottom, height) - Math.max(top, 0));
  return 1 - inside / area;
}

/**
 * The share of the pixels in a box that differ from the box's most frequent colour with at least
 * `minContrast`. `pixels` is RGBA, row by row, for a canvas `width` pixels wide. The box is cut to the
 * canvas first. A box with no pixel on the canvas has no ink.
 */
export function inkFraction(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  box: Box,
  minContrast: number,
): number {
  const left = Math.max(0, Math.floor(box[0]));
  const top = Math.max(0, Math.floor(box[1]));
  const right = Math.min(width, Math.ceil(box[2]));
  const bottom = Math.min(height, Math.ceil(box[3]));
  if (right <= left || bottom <= top) return 0;

  const counts = new Map<number, number>();
  for (let y = top; y < bottom; y++) {
    let at = (y * width + left) * 4;
    for (let x = left; x < right; x++, at += 4) {
      const colour = ((pixels[at] ?? 0) << 16) | ((pixels[at + 1] ?? 0) << 8) | (pixels[at + 2] ?? 0);
      counts.set(colour, (counts.get(colour) ?? 0) + 1);
    }
  }
  let main = 0;
  let most = 0;
  for (const [colour, count] of counts) if (count > most) [main, most] = [colour, count];
  const rgbOf = (colour: number): Rgb => [colour >> 16, (colour >> 8) & 255, colour & 255];
  const background = rgbOf(main);
  let ink = 0;
  for (const [colour, count] of counts)
    if (contrastRatio(rgbOf(colour), background) >= minContrast) ink += count;
  return ink / ((right - left) * (bottom - top));
}

/**
 * Stands in a page's visible text where a run that cannot be seen was. No quote that is stored can
 * contain it (`ground.ts` refuses a quote with this character), so a quote that reaches into hidden
 * text is not found in the visible text.
 */
export const HIDDEN_RUN = WITHHELD_MARK;

/** One page as it was painted: its runs, and its text with a line feed where a line ends. */
export type PageVisibility = {
  items: ItemVisibility[];
  /** Every run's text, as the text layer reads it. */
  allRaw: string;
  /** The same, with each run that cannot be seen replaced by `HIDDEN_RUN`. */
  visibleRaw: string;
};

/** What is known of one run when it is classified. */
export type ItemFacts = { fontPt: number; outside: number; ink: number };

/** Why a run is not visible, or undefined when it is. The first reason that holds, in this order. */
export function classify(facts: ItemFacts, config: VisibilityConfig): InvisibleReason | undefined {
  if (facts.outside > config.maxOutsideFraction) return "off_page";
  if (facts.fontPt < config.minVisibleFontPt) return "tiny";
  if (facts.ink < config.minInkFraction) return "no_ink";
  return undefined;
}

/** Why a page's visibility could not be worked out. Codes only. */
export type VisibilityFailure = "page-out-of-range" | "too-slow" | "unreadable";

/** The page could not be analysed. The document is then for a person; the check is not skipped. */
export class VisibilityError extends Error {
  override readonly name = "VisibilityError";
  constructor(readonly reason: VisibilityFailure) {
    super(`the page's visible text cannot be worked out: ${reason}`);
  }
}

export type AnalyseOptions = {
  config?: Partial<VisibilityConfig>;
  /**
   * The clock the budget is measured on: milliseconds from any fixed point. `processorTimeMs` unless a
   * test gives another.
   */
  now?: () => number;
};

/**
 * The processor time this process has used so far, in milliseconds. The budget of a page is measured
 * on this, not on the time of day. Elapsed time says how busy the machine is as much as what the page
 * costs: on a loaded machine an ordinary page was seen to take over two seconds of it, and a few
 * hundredths of a second of processor time. Processor time is not constant either: the same heavy page
 * cost between about 1.0 and 1.9 seconds of it as the load changed. And work done in this same process
 * at the same moment is counted too, so a page that is read while another document is being read can
 * be charged for part of its neighbour. An ordinary page uses a few per cent of the budget.
 */
export function processorTimeMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

type Canvas = { width: number; height: number };
type Context = { getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } };
type CanvasFactory = {
  create(width: number, height: number): { canvas: Canvas; context: Context };
  destroy(canvasAndContext: { canvas: Canvas; context: Context }): void;
};

/** A failure of pdf.js itself becomes `unreadable`. Nothing of the error is kept: it may quote the file. */
async function fromPdf<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw error instanceof VisibilityError ? error : new VisibilityError("unreadable");
  }
}

/**
 * Paints one page and says of every run of text on it whether a reader can see it, with the page's
 * text as the text layer joins it and the same text without the runs that cannot be seen. The page is painted at
 * `config.scale` and each run's box is looked at. Runs with no text but spaces are reported visible:
 * there is nothing in them to hide.
 *
 * Throws `VisibilityError` if the page does not exist, takes longer than the budget, or cannot be read.
 *
 * The time limit, and what it is worth. The budget is processor time (`processorTimeMs`). It is read
 * after each of the three steps (reading the text, painting, looking at the runs), and a page whose
 * work has used more than the budget is refused, whatever was worked out. That is all that is
 * promised: the limit decides what is done with a page that was slow. Nothing is stopped part-way: a
 * page is refused only once its step has finished, so the limit does not bound the time a page can
 * take, and it does not stop a file built to keep pdf.js busy. That needs the work in a thread that can
 * be ended, which this is not.
 */
export async function readPageVisibility(
  pdf: Uint8Array,
  pageNumber: number,
  options: AnalyseOptions = {},
): Promise<PageVisibility> {
  const config: VisibilityConfig = { ...DEFAULT_VISIBILITY, ...options.config };
  const now = options.now ?? processorTimeMs;
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new VisibilityError("page-out-of-range");

  const started = now();
  const checkBudget = () => {
    if (now() - started > config.pageBudgetMs) throw new VisibilityError("too-slow");
  };
  // pdf.js takes the buffer it is given for itself, so it gets a copy.
  const loading = getDocument({ ...PAINT_OPTIONS, data: new Uint8Array(pdf) });
  let painted: { canvas: Canvas; context: Context } | undefined;
  let factory: CanvasFactory | undefined;
  try {
    const document = await fromPdf(loading.promise);
    if (pageNumber > document.numPages) throw new VisibilityError("page-out-of-range");
    factory = document.canvasFactory as CanvasFactory;
    const page = await fromPdf(document.getPage(pageNumber));
    const viewport = page.getViewport({ scale: config.scale });
    const width = Math.ceil(viewport.width);
    const height = Math.ceil(viewport.height);
    const content = await fromPdf(page.getTextContent());
    checkBudget();

    painted = factory.create(width, height);
    await fromPdf(page.render({ canvas: painted.canvas as never, viewport }).promise);
    checkBudget();
    const pixels = painted.context.getImageData(0, 0, width, height).data;

    const items: ItemVisibility[] = [];
    let allRaw = "";
    let visibleRaw = "";
    let index = 0;
    for (const item of content.items) {
      if (!("str" in item)) continue;
      const entry: ItemVisibility = { index: index++, text: item.str, visible: true };
      if (item.str.trim() !== "") {
        const style = content.styles[item.fontName];
        const matrix = Util.transform(viewport.transform, item.transform) as unknown as Matrix;
        // Where the run is: its whole height, from the font's descent to its ascent.
        const box = itemBox(matrix, item.width, config.scale, style?.ascent ?? 0.8, style?.descent ?? -0.2);
        // Where its own ink is looked for: the band through the middle of its letters.
        const band = itemBox(matrix, item.width, config.scale, config.inkBandTopEm, config.inkBandBottomEm);
        const reason = classify(
          {
            fontPt: fontSizeOf(item.transform as number[]),
            outside: outsideFraction(box, width, height),
            ink: inkFraction(pixels, width, height, band, config.minContrast),
          },
          config,
        );
        if (reason !== undefined) {
          entry.visible = false;
          entry.reason = reason;
        }
      }
      items.push(entry);
      // The same joining as the text layer: a run's text, then a line feed if the run ends a line.
      const end = item.hasEOL ? "\n" : "";
      allRaw += item.str + end;
      visibleRaw += (entry.visible ? item.str : HIDDEN_RUN) + end;
    }
    page.cleanup();
    checkBudget();
    return { items, allRaw, visibleRaw };
  } finally {
    if (painted !== undefined && factory !== undefined) factory.destroy(painted);
    await loading.destroy();
  }
}

/**
 * Says of every run of text on one page whether a reader can see it: `{ index, text, visible, reason? }`
 * for each run, in the order of the text layer. See `readPageVisibility` for how, and for the limits.
 */
export async function analysePageVisibility(
  pdf: Uint8Array,
  pageNumber: number,
  options: AnalyseOptions = {},
): Promise<ItemVisibility[]> {
  return (await readPageVisibility(pdf, pageNumber, options)).items;
}
