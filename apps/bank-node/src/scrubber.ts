/*
 * The last line of defence for "secrets never leave" (#30): the node registers every secret it
 * loads, in each form it could be written in, and every log line and every response body passes
 * through `scrub` or `holds` before it goes out.
 *
 * This is a net, not the rule. The rule is that no code puts a secret into a response, a log
 * call, an error or an audit row; the tests check both.
 */

export const SCRUBBED = "[secret]";

export type Scrubber = {
  /** Registers a secret given as bytes: its hex (either case) and base64 forms are scrubbed. */
  addBytes(secret: Uint8Array): void;
  /** Registers a secret given as text (an API key, a password, a recovery phrase). */
  addText(secret: string): void;
  /** `text` with every registered secret replaced. */
  scrub(text: string): string;
  /** Whether `text` holds a registered secret. */
  holds(text: string): boolean;
};

/** Shorter than this, a value would match by accident and say little anyway. */
const MIN_LENGTH = 12;

export function createScrubber(): Scrubber {
  const needles = new Set<string>();
  const add = (value: string) => {
    if (value.length >= MIN_LENGTH) needles.add(value);
  };
  /** A needle as it appears inside a JSON string (quotes and backslashes escaped). */
  const inJson = (value: string) => JSON.stringify(value).slice(1, -1);

  return {
    addBytes(secret) {
      const buffer = Buffer.from(secret);
      const hex = buffer.toString("hex");
      add(hex);
      add(hex.toUpperCase());
      add(buffer.toString("base64"));
      add(buffer.toString("base64url"));
    },
    addText(secret) {
      add(secret);
      add(inJson(secret));
    },
    scrub(text) {
      let out = text;
      for (const needle of needles) if (out.includes(needle)) out = out.replaceAll(needle, SCRUBBED);
      return out;
    },
    holds(text) {
      for (const needle of needles) if (text.includes(needle)) return true;
      return false;
    },
  };
}
