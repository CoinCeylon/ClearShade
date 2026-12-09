import { describe, expect, it } from "vitest";

import { InvalidBlNumber, normaliseBlNumber } from "../src/index.js";
import { vectors } from "./vectors.js";

type Row = { input: string; output?: string; error?: boolean };
const rows = vectors.normalisation as Row[];

describe("normaliseBlNumber", () => {
  it("has at least 20 vector rows", () => {
    expect(rows.length).toBeGreaterThanOrEqual(20);
  });

  for (const row of rows) {
    const label = JSON.stringify(row.input);
    if (row.error) {
      it(`rejects ${label}`, () => {
        expect(() => normaliseBlNumber(row.input)).toThrow(InvalidBlNumber);
      });
    } else {
      it(`normalises ${label}`, () => {
        expect(normaliseBlNumber(row.input)).toBe(row.output);
      });
    }
  }

  it("normalise_is_idempotent", () => {
    for (const row of rows) {
      if (row.output !== undefined) expect(normaliseBlNumber(row.output)).toBe(row.output);
    }
  });
});
