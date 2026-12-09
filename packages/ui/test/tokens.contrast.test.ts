// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/*
 * WCAG 2.2 AA: text needs a contrast of at least 4.5:1 against its background, and things that are
 * not text (the focus ring) at least 3:1. This reads the real token file, so a colour changed there
 * without care fails here.
 */

const css = readFileSync(fileURLToPath(new URL("../src/tokens.css", import.meta.url)), "utf8");

/** The `--color-*` values declared inside one block, for example `@theme` or `[data-theme="bank-a"]`. */
function tokensIn(blockStart: string): Record<string, string> {
  const start = css.indexOf(blockStart);
  if (start === -1) throw new Error(`tokens.css has no block starting with ${blockStart}`);
  const block = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries(
    [...block.matchAll(/--color-([a-z-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1]!, m[2]!]),
  );
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

const base = tokensIn("@theme");
const token = (name: string, from: Record<string, string> = base): string => {
  const value = from[name];
  if (!value) throw new Error(`tokens.css has no --color-${name}`);
  return value;
};

const SURFACES = ["abyss", "hull", "deck"];
const TEXT = ["foam", "mist", "beacon", "starboard", "port", "cardano", "midnight", "offchain"];
const THEMES = ["bank-a", "bank-b", "bank-c"];

describe("colour tokens", () => {
  it("finds the tokens it is meant to check", () => {
    for (const name of [...SURFACES, ...TEXT, "accent", "accent-ink"])
      expect(token(name)).toMatch(/^#[0-9a-f]{6}$/i);
  });

  describe.each(SURFACES)("on the %s surface", (surface) => {
    it.each(TEXT)("%s text reaches 4.5:1", (text) => {
      expect(contrast(token(text), token(surface))).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("text on the main action button reaches 4.5:1", () => {
    expect(contrast(token("accent-ink"), token("accent"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token("beacon-ink"), token("beacon"))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(SURFACES)("the focus ring reaches 3:1 on %s", (surface) => {
    expect(contrast(token("accent"), token(surface))).toBeGreaterThanOrEqual(3);
  });

  describe.each(THEMES)("bank theme %s", (theme) => {
    const themed = tokensIn(`[data-theme="${theme}"]`);

    it("keeps button text at 4.5:1", () => {
      expect(contrast(token("accent-ink", themed), token("accent", themed))).toBeGreaterThanOrEqual(4.5);
    });

    it.each(SURFACES)("keeps accent text and the focus ring at 4.5:1 on %s", (surface) => {
      expect(contrast(token("accent", themed), token(surface))).toBeGreaterThanOrEqual(4.5);
    });
  });

  it("gives each bank a different accent", () => {
    const accents = THEMES.map((theme) => token("accent", tokensIn(`[data-theme="${theme}"]`)));
    expect(new Set([...accents, token("accent")]).size).toBe(4);
  });
});
