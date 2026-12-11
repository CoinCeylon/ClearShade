/**
 * Contrast between two colours, as WCAG 2 defines it (issue #60, step 3). Used to tell ink from the
 * background it is drawn on: text in the colour of the page has a contrast ratio of 1 with it.
 *
 * Pure arithmetic on 8-bit sRGB channels. Nothing here reads a document.
 */

/** An sRGB colour: red, green and blue, each 0 to 255. */
export type Rgb = readonly [red: number, green: number, blue: number];

/** One 8-bit sRGB channel as linear light, 0 to 1 (the WCAG 2 formula, with its 0.03928 threshold). */
function linear(channel: number): number {
  const c = Math.min(255, Math.max(0, channel)) / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance, 0 (black) to 1 (white): 0.2126 R + 0.7152 G + 0.0722 B on linear channels. */
export function relativeLuminance([red, green, blue]: Rgb): number {
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
}

/**
 * The WCAG contrast ratio of two colours, 1 (the same luminance) to 21 (black and white):
 * (lighter + 0.05) / (darker + 0.05). The order of the arguments does not matter.
 */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}
