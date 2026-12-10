/**
 * The cache of painted pages (issue #60, step 6): what painting found on a page, kept under the file's
 * hash and the page number, so that a check that is run again does not paint the same page twice.
 *
 * What is cached is text of the document, hidden text included. The real table is protected like the
 * documents themselves, and nothing of it is logged.
 *
 * This cache holds the answer of a security check, so it needs more care than the cache of model
 * answers. A wrong model answer still has to be found in the PDF; a cached page that says hidden text
 * is visible is simply believed. A page is checked for its shape and for agreeing with itself whenever
 * it is read, which catches damage. It cannot catch an entry that was written to deceive: whoever can
 * write to this cache can undo the check. Only the worker may write to it. Without a cache every page
 * is painted each time, which costs little.
 *
 * An entry belongs to the thresholds it was painted under: the key carries them, so that a change of
 * thresholds, or of how a page is analysed, does not reuse an old answer.
 */
import { z } from "zod";

import { WITHHELD_MARK } from "./text-layer.js";
import type { PageVisibility, VisibilityConfig } from "./visibility.js";

/** Changed whenever the way a page is analysed changes, so that pages cached before are not reused. */
export const VISIBILITY_ANALYSIS = "2026.12.2";

export type PageCacheKey = {
  /** SHA-256 of the file, lower-case hex. */
  sha256: string;
  /** 1-based. */
  page: number;
  /** The analysis and the thresholds the page was painted under (`visibilityVersion`). */
  version: string;
};

/** The analysis and every threshold that decides whether a run is visible, as one string. */
export function visibilityVersion(config: VisibilityConfig): string {
  const {
    minVisibleFontPt,
    maxOutsideFraction,
    minInkFraction,
    minContrast,
    inkBandBottomEm,
    inkBandTopEm,
    scale,
  } = config;
  return JSON.stringify([
    VISIBILITY_ANALYSIS,
    minVisibleFontPt,
    maxOutsideFraction,
    minInkFraction,
    minContrast,
    inkBandBottomEm,
    inkBandTopEm,
    scale,
  ]);
}

export interface PageVisibilityCache {
  get(key: PageCacheKey): Promise<unknown>;
  set(key: PageCacheKey, painted: PageVisibility): Promise<void>;
}

const CachedItem = z.strictObject({
  index: z.number().int().min(0),
  text: z.string(),
  visible: z.boolean(),
  reason: z.enum(["no_ink", "tiny", "off_page"]).optional(),
});
const CachedPage = z.strictObject({
  items: z.array(CachedItem),
  allRaw: z.string(),
  visibleRaw: z.string(),
});

const count = (text: string, mark: string) => text.split(mark).length - 1;

/**
 * A cached page as it may be used, or undefined if it is not one. Besides its shape, a page must agree
 * with itself: runs are numbered in order, a run is hidden exactly when it has a reason, the page's
 * whole text has no withheld mark, and its visible text has one mark for each hidden run.
 */
export function checkedPage(value: unknown): PageVisibility | undefined {
  const parsed = CachedPage.safeParse(value);
  if (!parsed.success) return undefined;
  const { items, allRaw, visibleRaw } = parsed.data;
  if (!items.every((item, position) => item.index === position)) return undefined;
  if (!items.every((item) => item.visible === (item.reason === undefined))) return undefined;
  if (allRaw.includes(WITHHELD_MARK)) return undefined;
  if (count(visibleRaw, WITHHELD_MARK) !== items.filter((item) => !item.visible).length) return undefined;
  return {
    items: items.map(({ index, text, visible, reason }) =>
      reason === undefined ? { index, text, visible } : { index, text, visible, reason },
    ),
    allRaw,
    visibleRaw,
  };
}

/** For tests. Keeps its own copies. */
export class InMemoryPageVisibilityCache implements PageVisibilityCache {
  readonly #pages = new Map<string, unknown>();
  static #text(key: PageCacheKey): string {
    return JSON.stringify([key.sha256, key.page, key.version]);
  }

  get(key: PageCacheKey): Promise<unknown> {
    const painted = this.#pages.get(InMemoryPageVisibilityCache.#text(key));
    return Promise.resolve(painted === undefined ? undefined : structuredClone(painted));
  }

  /** Takes anything, so that a test can put in a page that is damaged. */
  set(key: PageCacheKey, painted: unknown): Promise<void> {
    this.#pages.set(InMemoryPageVisibilityCache.#text(key), structuredClone(painted));
    return Promise.resolve();
  }

  get size(): number {
    return this.#pages.size;
  }
}
