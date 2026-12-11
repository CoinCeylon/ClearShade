import { utf8 } from "@clearshade/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { FIXTURE_NAMES } from "../../scripts/fixtures/documents.js";
import { readTextLayer } from "../../src/checks/text-layer.js";
import { DEFAULT_VISIBILITY, readPageVisibility, VisibilityError } from "../../src/checks/visibility.js";
import { pdf } from "./extraction-fixtures.js";
import { SLOW_MACHINE_MS, UNHURRIED_BUDGET_MS } from "./slow-machine.js";

/*
 * The budget of a page (issue #60, step 6) is two seconds of processor time. This file holds the real
 * clock to it, on the fixture documents and on one page made to be slower than its budget.
 *
 * Everything asserted here is processor time used by this test's own process, the quantity the budget
 * is in. Elapsed time is not looked at: it says how busy the machine is. Nothing is skipped on a slow
 * machine.
 *
 * What was measured, and what is asserted. On the laptop this was written on, a page of a fixture costs
 * 0.03 to 0.14 s of processor time once the painter is loaded (11 December 2026, three runs of each
 * page, the dearest kept): under a tenth of the budget. The CI runner does the same work 6 to 20 times
 * more slowly (the coordinator's measurement on the sanctions screening), so there the dearest page
 * may cost 2.8 s: more than the budget. A limit that holds on both is therefore 20 times what was
 * measured here, `PAGE_LIMIT_MS`, and the pages are painted with a budget they cannot run out of, so
 * that what is measured is the page's cost and not a refusal. On a runner that slow the product's
 * answer for such a page is `too-slow` and the document goes to a person: slower, and still safe.
 *
 * The test runner's own limits are widened for the same reason (slow-machine.ts), not for a busy
 * machine.
 */
vi.setConfig({ testTimeout: SLOW_MACHINE_MS, hookTimeout: SLOW_MACHINE_MS });

/** Twenty times the dearest page measured on the laptop (0.14 s), rounded up. */
const PAGE_LIMIT_MS = 3000;
/** What that page costs on the laptop, with some room: the limit the budget is compared with below. */
const LAPTOP_PAGE_MS = 150;

const used = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};

/**
 * A one-page PDF written out here: a line of text and many small filled shapes. Cheap to write and slow
 * to paint, which is what is wanted: the cost is in the painting, where the budget applies.
 */
function slowPage(shapes: number): Uint8Array {
  let content = "BT /F1 11 Tf 56 800 Td (Visible line: TOTAL USD 48,500.00) Tj ET\n";
  for (let n = 0; n < shapes; n++)
    content += `${((n % 7) / 7).toFixed(3)} 0.4 0.6 rg ${20 + (n % 280) * 2} ${20 + Math.floor(n / 280) * 5} 1.5 4 re f\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return utf8(body);
}

describe("the budget of a page, on the machine's own clock", () => {
  // One page is painted first, unmeasured: loading the painter costs something the first time, and
  // that is the cost of starting the process, not of whichever page happens to come first.
  beforeAll(async () => {
    await readPageVisibility(pdf("invoice.pdf"), 1, { config: { pageBudgetMs: UNHURRIED_BUDGET_MS } });
  });

  it("is two seconds, more than ten times what a page of a fixture costs on a laptop", () => {
    expect(DEFAULT_VISIBILITY.pageBudgetMs).toBe(2000);
    expect(DEFAULT_VISIBILITY.pageBudgetMs).toBeGreaterThan(10 * LAPTOP_PAGE_MS);
    expect(PAGE_LIMIT_MS).toBe(20 * LAPTOP_PAGE_MS);
  });

  it.each(FIXTURE_NAMES)(
    "%s: each page is painted and looked at in under twenty times what it costs on a laptop",
    async (name) => {
      const count = (await readTextLayer(pdf(name))).pages.length;
      expect(count).toBeGreaterThanOrEqual(1);
      for (let page = 1; page <= count; page++) {
        const before = used();
        const painted = await readPageVisibility(pdf(name), page, {
          config: { pageBudgetMs: UNHURRIED_BUDGET_MS },
        });
        const cost = used() - before;
        expect(Array.isArray(painted.items)).toBe(true);
        expect(cost, `page ${page}`).toBeLessThan(PAGE_LIMIT_MS);
      }
    },
  );

  it("a page that costs many times its budget is refused, and the same page within a large budget is not", async () => {
    const slow = slowPage(1000);
    // What the page costs, with a budget it cannot run out of.
    const before = used();
    const painted = await readPageVisibility(slow, 1, { config: { pageBudgetMs: UNHURRIED_BUDGET_MS } });
    const cost = used() - before;
    expect(
      painted.items.filter((item) => item.text.trim() !== "").map((item) => [item.text, item.visible]),
    ).toEqual([["Visible line: TOTAL USD 48,500.00", true]]);
    expect(cost).toBeGreaterThan(0);
    // With a tenth of that as its budget, it is refused. A page does not get cheaper when the machine is busy.
    const refused: unknown = await readPageVisibility(slow, 1, { config: { pageBudgetMs: cost / 10 } }).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(VisibilityError);
    expect((refused as VisibilityError).reason).toBe("too-slow");
  });
});
