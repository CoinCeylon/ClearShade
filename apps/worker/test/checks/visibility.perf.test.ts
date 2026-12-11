import { utf8 } from "@clearshade/shared";
import { beforeAll, describe, expect, it } from "vitest";

import { FIXTURE_NAMES } from "../../scripts/fixtures/documents.js";
import { readTextLayer } from "../../src/checks/text-layer.js";
import { DEFAULT_VISIBILITY, readPageVisibility, VisibilityError } from "../../src/checks/visibility.js";
import { pdf } from "./extraction-fixtures.js";

/*
 * The budget of a page (issue #60, step 6) is two seconds of processor time. This file holds the real
 * clock to it, on the fixture documents and on one page made to be slower than its budget.
 *
 * Everything asserted here is processor time used by this test's own process, the quantity the budget
 * is in. Elapsed time is not looked at: it says how busy the machine is. Nothing is skipped on a slow
 * machine and no limit of the test runner is changed. Each test does little work, so that the runner's
 * own time limits are far away even on a busy machine: about a fifth of a second of processor time at
 * the most.
 */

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
    await readPageVisibility(pdf("invoice.pdf"), 1);
  });

  it("is two seconds", () => {
    expect(DEFAULT_VISIBILITY.pageBudgetMs).toBe(2000);
  });

  it.each(FIXTURE_NAMES)("%s: each page is painted and looked at in under a quarter of it", async (name) => {
    const count = (await readTextLayer(pdf(name))).pages.length;
    expect(count).toBeGreaterThanOrEqual(1);
    for (let page = 1; page <= count; page++) {
      const before = used();
      const painted = await readPageVisibility(pdf(name), page);
      const cost = used() - before;
      expect(Array.isArray(painted.items)).toBe(true);
      expect(cost, `page ${page}`).toBeLessThan(DEFAULT_VISIBILITY.pageBudgetMs / 4);
    }
  });

  it("a page that costs many times its budget is refused, and the same page within a large budget is not", async () => {
    const slow = slowPage(1000);
    // What the page costs, with a budget it cannot run out of.
    const before = used();
    const painted = await readPageVisibility(slow, 1, { config: { pageBudgetMs: 600_000 } });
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
