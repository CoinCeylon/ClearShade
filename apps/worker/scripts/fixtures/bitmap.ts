/**
 * A picture of lines of text, for the scanned fixtures (issue #41, step 10). The glyphs are a 5 by 7
 * bitmap typeface written out below, so the picture is the same on every machine: no system font and no
 * drawing library is involved. Capital letters, digits and a little punctuation only.
 */

const GLYPHS: Readonly<Record<string, string>> = {
  A: "01110 10001 10001 11111 10001 10001 10001",
  B: "11110 10001 10001 11110 10001 10001 11110",
  C: "01110 10001 10000 10000 10000 10001 01110",
  D: "11110 10001 10001 10001 10001 10001 11110",
  E: "11111 10000 10000 11110 10000 10000 11111",
  F: "11111 10000 10000 11110 10000 10000 10000",
  G: "01110 10001 10000 10111 10001 10001 01111",
  H: "10001 10001 10001 11111 10001 10001 10001",
  I: "01110 00100 00100 00100 00100 00100 01110",
  J: "00111 00010 00010 00010 00010 10010 01100",
  K: "10001 10010 10100 11000 10100 10010 10001",
  L: "10000 10000 10000 10000 10000 10000 11111",
  M: "10001 11011 10101 10101 10001 10001 10001",
  N: "10001 11001 10101 10011 10001 10001 10001",
  O: "01110 10001 10001 10001 10001 10001 01110",
  P: "11110 10001 10001 11110 10000 10000 10000",
  Q: "01110 10001 10001 10001 10101 10010 01101",
  R: "11110 10001 10001 11110 10100 10010 10001",
  S: "01111 10000 10000 01110 00001 00001 11110",
  T: "11111 00100 00100 00100 00100 00100 00100",
  U: "10001 10001 10001 10001 10001 10001 01110",
  V: "10001 10001 10001 10001 10001 01010 00100",
  W: "10001 10001 10001 10101 10101 11011 10001",
  X: "10001 10001 01010 00100 01010 10001 10001",
  Y: "10001 10001 01010 00100 00100 00100 00100",
  Z: "11111 00001 00010 00100 01000 10000 11111",
  "0": "01110 10001 10011 10101 11001 10001 01110",
  "1": "00100 01100 00100 00100 00100 00100 01110",
  "2": "01110 10001 00001 00010 00100 01000 11111",
  "3": "11110 00001 00001 01110 00001 00001 11110",
  "4": "00010 00110 01010 10010 11111 00010 00010",
  "5": "11111 10000 11110 00001 00001 10001 01110",
  "6": "00110 01000 10000 11110 10001 10001 01110",
  "7": "11111 00001 00010 00100 01000 01000 01000",
  "8": "01110 10001 10001 01110 10001 10001 01110",
  "9": "01110 10001 10001 01111 00001 00010 01100",
  " ": "00000 00000 00000 00000 00000 00000 00000",
  ".": "00000 00000 00000 00000 00000 01100 01100",
  ",": "00000 00000 00000 00000 01100 00100 01000",
  ":": "00000 01100 01100 00000 01100 01100 00000",
  "-": "00000 00000 00000 11111 00000 00000 00000",
  "/": "00001 00001 00010 00100 01000 10000 10000",
  "'": "00100 00100 01000 00000 00000 00000 00000",
  "(": "00010 00100 01000 01000 01000 00100 00010",
  ")": "01000 00100 00010 00010 00010 00100 01000",
};

const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;

/** A greyscale picture: one byte per pixel, 0 black to 255 white, rows from the top. */
export type GreyImage = { width: number; height: number; pixels: Uint8Array };

/** Where the scanned page puts its text, in pixels. The picture is 827 by 1,169: A4 at 100 dpi. */
export const SCAN = {
  width: 827,
  height: 1169,
  /** Pixels per dot of the typeface. */
  dot: 2,
  left: 78,
  top: 87,
  lineHeight: 28,
} as const;

/** The width of one character cell in pixels: the glyph and one dot of space. */
export const SCAN_CELL = (GLYPH_WIDTH + 1) * SCAN.dot;
/** The height of the glyphs in pixels. */
export const SCAN_GLYPH_HEIGHT = GLYPH_HEIGHT * SCAN.dot;

/** The top edge of a line of the scanned page, in pixels from the top of the picture. */
export const scanLineTop = (line: number): number => SCAN.top + line * SCAN.lineHeight;

/** The lines as a scanned page would show them: dark ink on a white page, in capital letters. */
export function scanImage(lines: readonly string[]): GreyImage {
  const { width, height, dot } = SCAN;
  const pixels = new Uint8Array(width * height).fill(255);
  lines.forEach((line, row) => {
    const top = scanLineTop(row);
    Array.from(line.toUpperCase()).forEach((character, column) => {
      const glyph = GLYPHS[character];
      if (glyph === undefined)
        throw new Error(`the scan typeface has no glyph for ${JSON.stringify(character)}`);
      const left = SCAN.left + column * SCAN_CELL;
      if (left + SCAN_CELL > width || top + SCAN_GLYPH_HEIGHT > height)
        throw new Error("the text does not fit on the scanned page");
      glyph.split(" ").forEach((bits, y) => {
        for (let x = 0; x < GLYPH_WIDTH; x++) {
          if (bits[x] !== "1") continue;
          for (let dy = 0; dy < dot; dy++)
            pixels.fill(
              32,
              (top + y * dot + dy) * width + left + x * dot,
              (top + y * dot + dy) * width + left + (x + 1) * dot,
            );
        }
      });
    });
  });
  return { width, height, pixels };
}

/* A PNG file of the picture, written by hand so that its bytes do not depend on a compression library. */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const uint32 = (value: number) =>
  Uint8Array.of(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255);

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = concat([Uint8Array.from(type, (ch) => ch.charCodeAt(0)), data]);
  return concat([uint32(data.length), body, uint32(crc32(body))]);
}

/** The zlib stream of `data` in stored blocks: no compression, so there is exactly one way to write it. */
function zlibStored(data: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0x78, 0x01)];
  const BLOCK = 65535;
  for (let at = 0; at < data.length || at === 0; at += BLOCK) {
    const block = data.subarray(at, at + BLOCK);
    const last = at + BLOCK >= data.length ? 1 : 0;
    parts.push(
      Uint8Array.of(
        last,
        block.length & 255,
        block.length >>> 8,
        ~block.length & 255,
        (~block.length >>> 8) & 255,
      ),
      block,
    );
  }
  parts.push(uint32(adler32(data)));
  return concat(parts);
}

/** An 8-bit greyscale PNG of the picture. */
export function pngOf(image: GreyImage): Uint8Array {
  const { width, height, pixels } = image;
  const rows = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) rows.set(pixels.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  const header = concat([uint32(width), uint32(height), Uint8Array.of(8, 0, 0, 0, 0)]);
  return concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk("IHDR", header),
    chunk("IDAT", zlibStored(rows)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
