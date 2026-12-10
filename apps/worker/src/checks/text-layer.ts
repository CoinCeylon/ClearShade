/**
 * The text a PDF itself carries, page by page (issue #41, step 7; DESIGN §10.1 step 3). Grounding
 * compares every quote the model returns with this text, so the model's word is never taken for what a
 * document says.
 *
 * The PDF is an uploaded file: hostile input. It is only parsed. pdf.js runs no script of the document
 * (it has no scripting unless a sandbox is wired in, and none is), fetches nothing, uses no system font,
 * and the pinned release has no code path that evaluates text as code: the `isEvalSupported` option that
 * older releases needed set to false no longer exists in it. A test holds that to be true of the build.
 */
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

/** A page with fewer non-space characters than this has no text layer. */
export const MIN_TEXT_CHARACTERS = 20;
/** A document with more pages than this is not read. */
export const MAX_PAGES = 200;
/** A page with more characters of text than this is not read. */
export const MAX_PAGE_CHARACTERS = 500_000;

/** The limits on what is read. The defaults are the constants above. */
export type TextLayerLimits = { maxPages: number; maxPageCharacters: number };

export type PageText = {
  /** 1-based. */
  page: number;
  /** The page's text: NFKC, every run of white space one space, trimmed. */
  text: string;
  /**
   * The same text with a word that was hyphenated across two lines written as one word: once without
   * the hyphen ("docu-" / "ments" as "documents") and once with it ("Colombo-" / "Hamburg" as
   * "Colombo-Hamburg"). A quote is looked for in `text` and in each of these.
   */
  joined: readonly string[];
  /** False when the page has fewer than `MIN_TEXT_CHARACTERS` non-space characters. */
  hasText: boolean;
};

export type TextLayer = {
  pages: readonly PageText[];
  /** True when no page has a text layer: the document is a scan, and nothing in it can be grounded. */
  scanned: boolean;
};

/** Why a PDF could not be read. Codes only: never a message that could quote the document. */
export type UnreadableReason = "not-a-pdf" | "password-protected" | "too-many-pages" | "too-much-text";

/** The file cannot be read as a PDF. The document is for a person to look at; nothing is retried. */
export class UnreadablePdf extends Error {
  override readonly name = "UnreadablePdf";
  constructor(readonly reason: UnreadableReason) {
    super(`the PDF cannot be read: ${reason}`);
  }
}

/**
 * Put into a page's text in place of something a quote must not be found in: a passage reported as an
 * instruction, or a run of text that cannot be seen. It survives normalising, and no quote that is
 * stored can contain it (grounding refuses a quote with this character), so a quote cannot match
 * across it.
 */
export const WITHHELD_MARK = "\u0000";

/** NFKC (so ligatures and full-width forms compare as plain letters), white space collapsed, trimmed. */
export function normaliseText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/** A hyphen at the end of a line, between two letters or digits: hyphen-minus, soft hyphen, hyphen. */
const LINE_HYPHEN = /(?<=[\p{L}\p{N}])[-\u00AD\u2010][^\S\n]*\n\s*(?=[\p{L}\p{N}])/gu;

/**
 * Text that still has its line feeds, with each word that was hyphenated across two lines written as
 * one word: once without the hyphen and once with it. Not yet normalised.
 */
export function joinLineHyphens(raw: string): [string, string] {
  return [raw.replace(LINE_HYPHEN, ""), raw.replace(LINE_HYPHEN, "-")];
}

/** One page's text in the forms grounding compares with. `raw` has a line feed where a line ends. */
export function pageTextOf(page: number, raw: string): PageText {
  const text = normaliseText(raw);
  const joined = new Set(joinLineHyphens(raw).map(normaliseText));
  joined.delete(text);
  return {
    page,
    text,
    joined: [...joined],
    hasText: text.replaceAll(" ", "").length >= MIN_TEXT_CHARACTERS,
  };
}

/** True if the normalised quote is on the page, as printed or with line-end hyphens joined. */
export function pageHasQuote(page: PageText, normalisedQuote: string): boolean {
  if (normalisedQuote === "") return false;
  return (
    page.text.includes(normalisedQuote) || page.joined.some((variant) => variant.includes(normalisedQuote))
  );
}

/** What pdf.js is told for every document. No network, no fonts of the machine, no forms, no eval. */
export const PDF_OPTIONS = {
  verbosity: VerbosityLevel.ERRORS,
  useSystemFonts: false,
  disableFontFace: true,
  useWorkerFetch: false,
  isOffscreenCanvasSupported: false,
  isImageDecoderSupported: false,
  enableXfa: false,
  disableRange: true,
  disableStream: true,
  disableAutoFetch: true,
  stopAtErrors: false,
} as const;

function unreadable(error: unknown): UnreadablePdf {
  const name = error instanceof Error ? error.name : "";
  return new UnreadablePdf(name === "PasswordException" ? "password-protected" : "not-a-pdf");
}

/**
 * Reads the text layer of a PDF. Throws `UnreadablePdf` for a file pdf.js cannot open, one that needs a
 * password, or one over the limits.
 */
export async function readTextLayer(
  pdf: Uint8Array,
  limits: Partial<TextLayerLimits> = {},
): Promise<TextLayer> {
  const maxPages = limits.maxPages ?? MAX_PAGES;
  const maxPageCharacters = limits.maxPageCharacters ?? MAX_PAGE_CHARACTERS;
  // pdf.js takes the buffer it is given for itself, so it gets a copy.
  const loading = getDocument({ ...PDF_OPTIONS, data: new Uint8Array(pdf) });
  try {
    const document = await loading.promise.catch((error: unknown) => {
      throw unreadable(error);
    });
    if (document.numPages > maxPages) throw new UnreadablePdf("too-many-pages");
    const pages: PageText[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      let raw = "";
      try {
        const page = await document.getPage(number);
        const content = await page.getTextContent();
        for (const item of content.items) {
          if (!("str" in item)) continue;
          raw += item.hasEOL ? `${item.str}\n` : item.str;
          if (raw.length > maxPageCharacters) throw new UnreadablePdf("too-much-text");
        }
        page.cleanup();
      } catch (error) {
        throw error instanceof UnreadablePdf ? error : unreadable(error);
      }
      pages.push(pageTextOf(number, raw));
    }
    return { pages, scanned: pages.every((page) => !page.hasText) };
  } finally {
    await loading.destroy();
  }
}
