/*
 * Links to a block explorer. The address of the explorer is configuration that the app passes in:
 * this package knows no URLs (threat T24).
 */

const HASH = /^[0-9a-f]{64}$/i;
const PLACEHOLDER = "{hash}";

/**
 * Fills `{hash}` in an explorer URL template, such as "https://explorer.example/tx/{hash}".
 *
 * Returns null, and so no link, when the hash is not a 32-byte transaction hash in hexadecimal or
 * the template is not a web address with a `{hash}` in it. A value that is not a hash can therefore
 * never change where the link goes.
 */
export function txUrl(template: string, hash: string): string | null {
  if (!HASH.test(hash) || !template.includes(PLACEHOLDER)) return null;
  let url: URL;
  try {
    url = new URL(template.replaceAll(PLACEHOLDER, hash.toLowerCase()));
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}
