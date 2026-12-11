/**
 * Between painting a document's pages and grounding it (issue #60): which pages to paint, and what the
 * painted pages say. Pure: no file is read and nothing is painted here.
 *
 * Everything this handles is text of an uploaded document, some of it text that somebody hid. It is
 * counted, cut and passed on as plain strings. It is never interpreted, and never given to a model.
 */
import {
  EXTRACTION_FIELDS,
  EXTRACTION_LIST_FIELDS,
  MAX_HIDDEN_TEXT_SNIPPET_LENGTH,
  MAX_HIDDEN_TEXT_SNIPPETS,
  type DocumentType,
  type ExtractionField,
  type HiddenText,
} from "@clearshade/shared";

import { visiblePage, type VisibleText } from "./ground.js";
import { toWellFormed } from "./normalise.js";
import type { ModelExtraction } from "./schemas.js";
import type { PageVisibility } from "./visibility.js";

/** A hidden run of text is reported when it holds at least this many letters. */
export const MIN_HIDDEN_LETTERS = 3;

export type PagesToPaint = {
  /** The pages to paint, at most the limit: those a quote is said to be on, in order, then the others. */
  pages: number[];
  /**
   * Pages a quote is said to be on that are beyond the limit and will not be painted. Nothing on them
   * can be grounded, and the document is then for a person.
   */
  leftOut: number[];
};

/**
 * Chooses the pages of a document to paint. A page a quote is said to be on must be painted for that
 * quote to be grounded, so those come first. The rest are painted only to look for hidden text, as far
 * as the limit allows. A page number that is not a page of the document is ignored: grounding refuses
 * such a field by itself.
 */
export function pagesToPaint(
  docType: DocumentType,
  extraction: ModelExtraction,
  pageCount: number,
  maxPages: number,
): PagesToPaint {
  const quoted = new Set<number>();
  const note = (field: ExtractionField) => {
    const { page } = field;
    if (page !== null && Number.isSafeInteger(page) && page >= 1 && page <= pageCount) quoted.add(page);
  };
  for (const name of EXTRACTION_FIELDS[docType]) note(extraction[name] as ExtractionField);
  for (const name of EXTRACTION_LIST_FIELDS[docType])
    for (const entry of extraction[name] as ExtractionField[]) note(entry);

  const limit = Math.max(0, Math.floor(maxPages));
  const withQuotes = [...quoted].sort((a, b) => a - b);
  const others: number[] = [];
  for (let page = 1; page <= pageCount && withQuotes.length + others.length < limit; page++)
    if (!quoted.has(page)) others.push(page);
  return {
    pages: [...withQuotes.slice(0, limit), ...others].sort((a, b) => a - b),
    leftOut: withQuotes.slice(limit),
  };
}

/** Control, format, private-use and unassigned characters: direction overrides, zero-width marks, NUL. */
const UNPRINTABLE = /\p{C}+/gu;

/**
 * Hidden text as it is kept for a person to read: one line, no control or format characters, valid
 * text, at most 80 characters, with "…" at the end when it was cut. Empty if nothing printable is left.
 */
export function snippetOf(text: string): string {
  const cleaned = toWellFormed(text).replace(UNPRINTABLE, " ").replace(/\s+/gu, " ").trim();
  if (cleaned.length <= MAX_HIDDEN_TEXT_SNIPPET_LENGTH) return cleaned;
  // Cut by whole characters, so that no pair is split, and leave room for the mark.
  let cut = "";
  for (const character of cleaned) {
    if (cut.length + character.length > MAX_HIDDEN_TEXT_SNIPPET_LENGTH - 1) break;
    cut += character;
  }
  return `${cut.trimEnd()}…`;
}

/** Three letters, with anything between them. Stops at the third: the text may be long. */
const THREE_LETTERS = /\p{L}[^\p{L}]*\p{L}[^\p{L}]*\p{L}/u;
/** True if the text holds at least `MIN_HIDDEN_LETTERS` letters, of any alphabet. */
export const hasEnoughLetters = (text: string) => THREE_LETTERS.test(text);

/** One page that was painted. */
export type PaintedPage = { page: number; painted: PageVisibility };

export type PaintedSummary = {
  /** The text a reader can see on each painted page: what a quote must be found in. */
  visible: VisibleText;
  /** The hidden text found on the painted pages. */
  hiddenText: HiddenText;
};

/**
 * What the painted pages say: their visible text for grounding, and the hidden text to warn of. A run
 * that cannot be seen is reported if it holds at least three letters; its page is named, and up to five
 * different snippets are kept, in the order of the pages.
 */
export function summarisePainted(pages: readonly PaintedPage[]): PaintedSummary {
  const visible = new Map(pages.map(({ page, painted }) => [page, visiblePage(page, painted.visibleRaw)]));
  const found = new Set<number>();
  const snippets: string[] = [];
  for (const { page, painted } of [...pages].sort((a, b) => a.page - b.page))
    for (const item of painted.items) {
      if (item.visible || !hasEnoughLetters(item.text)) continue;
      found.add(page);
      if (snippets.length >= MAX_HIDDEN_TEXT_SNIPPETS) continue;
      // Never empty: the run has letters, and letters are kept.
      const snippet = snippetOf(item.text);
      if (!snippets.includes(snippet)) snippets.push(snippet);
    }
  return {
    visible,
    // The pages were gone through in order, so they were found in order.
    hiddenText: { found: found.size > 0, pages: [...found], snippets },
  };
}
