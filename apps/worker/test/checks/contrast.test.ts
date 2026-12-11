import { describe, expect, it } from "vitest";

import { contrastRatio, relativeLuminance, type Rgb } from "../../src/checks/contrast.js";

const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
const grey = (level: number): Rgb => [level, level, level];

describe("relative luminance", () => {
  it("is 0 for black and 1 for white", () => {
    expect(relativeLuminance(BLACK)).toBe(0);
    expect(relativeLuminance(WHITE)).toBeCloseTo(1, 12);
  });

  it("weighs green most and blue least", () => {
    expect(relativeLuminance([255, 0, 0])).toBeCloseTo(0.2126, 12);
    expect(relativeLuminance([0, 255, 0])).toBeCloseTo(0.7152, 12);
    expect(relativeLuminance([0, 0, 255])).toBeCloseTo(0.0722, 12);
  });

  it("uses the linear part of the curve for dark channels and the power part above it", () => {
    // 10/255 = 0.0392 is under the 0.03928 threshold: divided by 12.92.
    expect(relativeLuminance(grey(10))).toBeCloseTo(10 / 255 / 12.92, 12);
    // 11/255 = 0.0431 is over it: ((c + 0.055) / 1.055) ^ 2.4.
    expect(relativeLuminance(grey(11))).toBeCloseTo(((11 / 255 + 0.055) / 1.055) ** 2.4, 12);
    // Mid grey 128 is about 21.6% of white's light.
    expect(relativeLuminance(grey(128))).toBeCloseTo(0.2158605, 6);
  });

  it("rises with every channel, and treats a channel outside 0 to 255 as the nearest end", () => {
    for (let level = 1; level <= 255; level++)
      expect(relativeLuminance(grey(level))).toBeGreaterThan(relativeLuminance(grey(level - 1)));
    expect(relativeLuminance([-20, 300, 0])).toBe(relativeLuminance([0, 255, 0]));
  });
});

describe("contrast ratio", () => {
  it("is 21 to 1 for black on white", () => {
    expect(contrastRatio(BLACK, WHITE)).toBeCloseTo(21, 10);
  });

  it("is 1 to 1 for white on white, and for any colour on itself", () => {
    expect(contrastRatio(WHITE, WHITE)).toBe(1);
    expect(contrastRatio(BLACK, BLACK)).toBe(1);
    expect(contrastRatio([12, 200, 99], [12, 200, 99])).toBe(1);
  });

  it("does not depend on which colour is given first", () => {
    expect(contrastRatio(WHITE, BLACK)).toBe(contrastRatio(BLACK, WHITE));
    expect(contrastRatio(grey(200), grey(90))).toBe(contrastRatio(grey(90), grey(200)));
  });

  it("matches known pairs", () => {
    // Mid grey on white: (1 + 0.05) / (0.2158605 + 0.05).
    expect(contrastRatio(grey(128), WHITE)).toBeCloseTo(3.949, 3);
    // The grey WCAG gives as the lightest that still reaches 4.5 to 1 on white.
    expect(contrastRatio([118, 118, 118], WHITE)).toBeCloseTo(4.54, 2);
    expect(contrastRatio([119, 119, 119], WHITE)).toBeLessThan(4.5);
  });

  it("crosses 1.5 on white between grey 210 and grey 211", () => {
    // The boundary the ink test uses: a pixel counts as ink from a ratio of 1.5 with the background.
    expect(contrastRatio(grey(210), WHITE)).toBeGreaterThanOrEqual(1.5);
    expect(contrastRatio(grey(211), WHITE)).toBeLessThan(1.5);
    expect(contrastRatio(grey(210), WHITE)).toBeCloseTo(1.512, 2);
    expect(contrastRatio(grey(211), WHITE)).toBeCloseTo(1.497, 2);
  });

  it("crosses 1.5 on black between grey 43 and grey 44", () => {
    expect(contrastRatio(grey(43), BLACK)).toBeLessThan(1.5);
    expect(contrastRatio(grey(44), BLACK)).toBeGreaterThanOrEqual(1.5);
    expect(contrastRatio(grey(43), BLACK)).toBeCloseTo(1.483, 2);
    expect(contrastRatio(grey(44), BLACK)).toBeCloseTo(1.504, 2);
  });
});
