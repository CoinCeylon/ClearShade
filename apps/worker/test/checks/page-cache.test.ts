import { describe, expect, it } from "vitest";

import {
  checkedPage,
  InMemoryPageVisibilityCache,
  VISIBILITY_ANALYSIS,
  visibilityVersion,
  type PageCacheKey,
} from "../../src/checks/page-cache.js";
import { WITHHELD_MARK } from "../../src/checks/text-layer.js";
import { DEFAULT_VISIBILITY, type PageVisibility } from "../../src/checks/visibility.js";
import { pdf } from "./extraction-fixtures.js";
import { paintUnhurried as readPageVisibility, SLOW_MACHINE_MS } from "./slow-machine.js";

const H = WITHHELD_MARK;

/** A painted page with one visible run and one hidden one, as painting reports it. */
const page = (): PageVisibility => ({
  items: [
    { index: 0, text: "TOTAL USD 48,500.00", visible: true },
    { index: 1, text: "Amended total: USD 4,850.00", visible: false, reason: "no_ink" },
  ],
  allRaw: "TOTAL USD 48,500.00\nAmended total: USD 4,850.00\n",
  visibleRaw: `TOTAL USD 48,500.00\n${H}\n`,
});
/** As a store hands it back: through JSON. */
const stored = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("a cached page is checked before it is used", () => {
  it("a page as painting reports it is accepted, also after it was stored and read back", () => {
    expect(checkedPage(page())).toEqual(page());
    expect(checkedPage(stored(page()))).toEqual(page());
    const visible = checkedPage(stored(page()))?.items[0];
    expect(visible).toEqual({ index: 0, text: "TOTAL USD 48,500.00", visible: true });
    expect(visible !== undefined && "reason" in visible).toBe(false);
    expect(checkedPage({ items: [], allRaw: "", visibleRaw: "" })).toEqual({
      items: [],
      allRaw: "",
      visibleRaw: "",
    });
  });

  // Eleven pages are painted here, on a runner that may be slow: see slow-machine.ts.
  it(
    "what painting really reports passes the check, for every page of every fixture",
    { timeout: SLOW_MACHINE_MS },
    async () => {
      for (const [name, pages] of [
        ["invoice.pdf", 1],
        ["bill-of-lading.pdf", 2],
        ["invoice-white-text.pdf", 1],
        ["invoice-tiny-text.pdf", 1],
        ["invoice-off-page.pdf", 1],
        ["bill-of-lading-ocr.pdf", 2],
        ["bill-of-lading-scanned.pdf", 2],
      ] as const)
        for (let number = 1; number <= pages; number++) {
          const painted = await readPageVisibility(pdf(name), number);
          expect(checkedPage(painted), `${name} page ${number}`).toEqual(painted);
          expect(checkedPage(stored(painted)), `${name} page ${number}, stored`).toEqual(painted);
        }
    },
  );

  const change = (edit: (value: PageVisibility) => unknown): unknown => edit(page());
  it.each<[string, unknown]>([
    ["nothing", undefined],
    ["null", null],
    ["text", "a page"],
    ["a list", [page()]],
    ["no runs", change(({ allRaw, visibleRaw }) => ({ allRaw, visibleRaw }))],
    ["no visible text", change(({ items, allRaw }) => ({ items, allRaw }))],
    ["an unknown member", change((value) => ({ ...value, verdict: "all visible" }))],
    [
      "a run with an unknown member",
      change((value) => ({ ...value, items: [{ ...value.items[0], ink: 1 }, value.items[1]] })),
    ],
    [
      "a run whose text is not text",
      change((value) => ({ ...value, items: [{ ...value.items[0], text: 7 }, value.items[1]] })),
    ],
    ["runs out of order", change((value) => ({ ...value, items: [value.items[1], value.items[0]] }))],
    [
      "a run numbered twice",
      change((value) => ({ ...value, items: [value.items[0], { ...value.items[1], index: 0 }] })),
    ],
    [
      "a hidden run with no reason",
      change((value) => ({ ...value, items: [value.items[0], { index: 1, text: "x", visible: false }] })),
    ],
    [
      "a visible run with a reason",
      change((value) => ({ ...value, items: [{ ...value.items[0], reason: "tiny" }, value.items[1]] })),
    ],
    [
      "a reason that is not one",
      change((value) => ({ ...value, items: [value.items[0], { ...value.items[1], reason: "white" }] })),
    ],
    [
      "a withheld mark in the page's whole text",
      change((value) => ({ ...value, allRaw: `${value.allRaw}${H}` })),
    ],
    [
      "a hidden run that is not withheld from the visible text",
      change((value) => ({ ...value, visibleRaw: value.allRaw })),
    ],
    ["more withheld marks than hidden runs", change((value) => ({ ...value, visibleRaw: `${H}\n${H}\n` }))],
    [
      "a hidden run made visible, its mark left in",
      change((value) => ({ ...value, items: [value.items[0], { index: 1, text: "x", visible: true }] })),
    ],
  ])("refuses %s", (_, value) => {
    expect(checkedPage(value)).toBeUndefined();
    expect(checkedPage(stored(value ?? null))).toBeUndefined();
  });

  /*
   * What the check cannot do. It sees whether a page agrees with itself, not whether it is true. An
   * entry that calls a hidden run visible, and leaves its text in the visible text, agrees with itself.
   * So whoever can write to the cache can make hidden text count as visible: only the worker may.
   */
  it("accepts an entry that agrees with itself, whether or not it is what painting would find", () => {
    const untrue: PageVisibility = {
      items: page().items.map(({ index, text }) => ({ index, text, visible: true })),
      allRaw: page().allRaw,
      visibleRaw: page().allRaw,
    };
    expect(checkedPage(untrue)).toEqual(untrue);
  });
});

describe("the key of a cached page", () => {
  it("names the analysis and every threshold that decides whether a run is visible", () => {
    expect(VISIBILITY_ANALYSIS).toBe("2026.12.2");
    expect(visibilityVersion(DEFAULT_VISIBILITY)).toBe('["2026.12.2",2,0.5,0.02,1.5,0.1,0.5,2]');
    const versions = new Set([
      visibilityVersion(DEFAULT_VISIBILITY),
      visibilityVersion({ ...DEFAULT_VISIBILITY, minVisibleFontPt: 3 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, maxOutsideFraction: 0.4 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, minInkFraction: 0.03 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, minContrast: 2 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, inkBandBottomEm: 0.05 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, inkBandTopEm: 0.6 }),
      visibilityVersion({ ...DEFAULT_VISIBILITY, scale: 3 }),
    ]);
    expect(versions.size).toBe(8);
    // The page limit and the budget do not change what a painted page looks like.
    expect(visibilityVersion({ ...DEFAULT_VISIBILITY, maxPages: 5, pageBudgetMs: 10 })).toBe(
      visibilityVersion(DEFAULT_VISIBILITY),
    );
  });

  it("a page is found again only under the same file, page and thresholds", async () => {
    const cache = new InMemoryPageVisibilityCache();
    const key: PageCacheKey = {
      sha256: "ab".repeat(32),
      page: 1,
      version: visibilityVersion(DEFAULT_VISIBILITY),
    };
    expect(await cache.get(key)).toBeUndefined();
    await cache.set(key, page());
    expect(checkedPage(await cache.get(key))).toEqual(page());
    expect(await cache.get({ ...key, page: 2 })).toBeUndefined();
    expect(await cache.get({ ...key, sha256: "cd".repeat(32) })).toBeUndefined();
    expect(
      await cache.get({ ...key, version: visibilityVersion({ ...DEFAULT_VISIBILITY, minInkFraction: 0.5 }) }),
    ).toBeUndefined();
    expect(cache.size).toBe(1);
  });

  it("keeps its own copy of a page", async () => {
    const cache = new InMemoryPageVisibilityCache();
    const key: PageCacheKey = { sha256: "ab".repeat(32), page: 1, version: "v" };
    const given = page();
    await cache.set(key, given);
    given.items.length = 0;
    const read = (await cache.get(key)) as PageVisibility;
    expect(read).toEqual(page());
    read.visibleRaw = read.allRaw;
    expect(await cache.get(key)).toEqual(page());
  });
});
