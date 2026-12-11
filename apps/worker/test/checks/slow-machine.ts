/*
 * For the test files that paint real pages.
 *
 * Painting is processor work, and the CI runner does it far more slowly than a developer's laptop: the
 * coordinator measured the sanctions screening there at 6 to 20 times the processor time it takes here.
 * On this laptop the first page painted in a process costs up to 0.9 s of processor time and each page
 * after it up to 0.14 s (measured on the fixture documents, 11 December 2026). Twenty times that is
 * 18 s and 2.8 s: more than the test runner's own 5 s for a test, and more than the 2 s of processor
 * time a page is allowed by `DEFAULT_VISIBILITY.pageBudgetMs`.
 *
 * So, in these files:
 *  - a test and a hook get two minutes (`SLOW_MACHINE_MS`). That is for the runner's speed. It is not
 *    for a busy machine: locally the heavy runs still go one at a time;
 *  - a test that is not about the time a page may take paints with a budget no machine runs out of
 *    (`paintUnhurried`). The budget itself is tested with clocks that the tests set, in
 *    `visibility.test.ts`, and on the real clock in `visibility.perf.test.ts`.
 */
import {
  readPageVisibility,
  type AnalyseOptions,
  type ItemVisibility,
  type PageVisibility,
} from "../../src/checks/visibility.js";

/** The time limit of a test or a hook in a file that paints pages. */
export const SLOW_MACHINE_MS = 120_000;

/** One hour of processor time: a budget that says "this test is not about the budget". */
export const UNHURRIED_BUDGET_MS = 3_600_000;

/** `readPageVisibility` with the unhurried budget, unless the test gives a budget of its own. */
export function paintUnhurried(
  pdf: Uint8Array,
  page: number,
  options: AnalyseOptions = {},
): Promise<PageVisibility> {
  return readPageVisibility(pdf, page, {
    ...options,
    config: { pageBudgetMs: UNHURRIED_BUDGET_MS, ...options.config },
  });
}

/** `analysePageVisibility` with the unhurried budget. */
export async function analyseUnhurried(
  pdf: Uint8Array,
  page: number,
  options: AnalyseOptions = {},
): Promise<ItemVisibility[]> {
  return (await paintUnhurried(pdf, page, options)).items;
}
