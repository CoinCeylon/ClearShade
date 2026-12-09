import { normaliseDocSalt } from "./pdf-check";

/*
 * The link in a printed bill's QR code: /verify?t=<title ID>&s=<document salt>.
 *
 * The salt is the document salt only: it is meant to travel with the bill. The bill-number salt
 * never appears in a link, and this page never accepts a bill number.
 */

type Query = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export type DeepLink = {
  /** What the link gave as the title ID, as text. Checked for form where it is used. */
  typed: string;
  /** The document salt in its one spelling, or null when the link had none or a malformed one. */
  salt: string | null;
  /** The link carried a salt, but not a well-formed one. It is ignored, and the page says so. */
  saltInvalid: boolean;
};

/** Reads `t` and `s` from the query. Null when the address names no title. */
export function readDeepLink(query: Query): DeepLink | null {
  const title = first(query.t);
  if (title === undefined) return null;
  const typedSalt = first(query.s);
  const salt = typedSalt === undefined ? null : normaliseDocSalt(typedSalt);
  return {
    typed: title.slice(0, 200),
    salt,
    saltInvalid: typedSalt !== undefined && typedSalt.trim() !== "" && salt === null,
  };
}

/** The address a bill's QR code holds. The carrier portal prints it. */
export function verifyLink(appUrl: string, titleId: string, docSalt: string): string {
  const query = new URLSearchParams({ t: titleId, s: docSalt });
  return `${appUrl.replace(/\/+$/, "")}/verify?${query.toString()}`;
}
