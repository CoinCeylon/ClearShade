/**
 * Name normalisation for sanctions screening (issue #59). Looser than the party normalisation of the
 * other rules on purpose: here a false match costs a person a look, and a missed match costs much more.
 *
 * The text is a party or vessel name copied from a document, or a name from a sanctions list. It is
 * only compared. Every step runs in linear time.
 */

/** Legal forms. They say nothing about who a party is, so they are dropped wherever they stand. */
const LEGAL_FORMS: ReadonlySet<string> = new Set([
  "LTD",
  "LIMITED",
  "PVT",
  "PRIVATE",
  "LLC",
  "INC",
  "CO",
  "COMPANY",
  "GMBH",
  "SA",
  "PLC",
  "CORP",
]);

/** Latin letters that NFKD does not take apart. */
const LATIN_FOLD: Readonly<Record<string, string>> = {
  Ø: "O",
  Ł: "L",
  Đ: "D",
  Ð: "D",
  Ħ: "H",
  Ŧ: "T",
  Æ: "AE",
  Œ: "OE",
  Þ: "TH",
  ẞ: "SS",
  Ŋ: "N",
};

/**
 * Capital letters of the Cyrillic and Greek alphabets that are drawn like a Latin capital. Folded for
 * matching only, so that a listed name respelled with look-alikes still scores as itself. A name that
 * needed this fold is also reported as not reliably screened (`foreign`).
 */
const LOOK_ALIKE: Readonly<Record<string, string>> = {
  // Cyrillic
  А: "A",
  В: "B",
  Е: "E",
  Ѕ: "S",
  І: "I",
  Ј: "J",
  К: "K",
  М: "M",
  Н: "H",
  О: "O",
  Р: "P",
  С: "C",
  Т: "T",
  У: "Y",
  Х: "X",
  // Greek
  Α: "A",
  Β: "B",
  Ε: "E",
  Ζ: "Z",
  Η: "H",
  Ι: "I",
  Κ: "K",
  Μ: "M",
  Ν: "N",
  Ο: "O",
  Ρ: "P",
  Τ: "T",
  Υ: "Y",
  Χ: "X",
};

/** The longest normalised name that is compared. Longer text is not a name, and is not screened. */
export const MAX_NAME_LENGTH = 200;

export type ScreenedName = {
  /** The words that are compared: upper case, no diacritics, no punctuation, no legal forms. */
  tokens: readonly string[];
  /** The words joined by single spaces. */
  spaced: string;
  /** The words joined with nothing between them: what is left when spacing is ignored. */
  joined: string;
  /**
   * True if the name has a letter outside A to Z even after diacritics are removed. Such a name cannot be
   * screened reliably against lists kept in Latin letters.
   */
  foreign: boolean;
};

const fold = (text: string, table: Readonly<Record<string, string>>): string =>
  Array.from(text, (ch) => (Object.hasOwn(table, ch) ? (table[ch] ?? ch) : ch)).join("");

/**
 * 1. NFKD, combining marks removed (diacritics), invisible format characters removed, upper case.
 * 2. Letters of other alphabets noted, then look-alikes folded to the Latin letter they imitate.
 * 3. Punctuation and symbols become spaces; spaces are collapsed.
 * 4. Legal forms are dropped (unless nothing else is left), and for a vessel a leading MV, M/V, MT or SS.
 */
export function normaliseName(text: string, options: { vessel?: boolean } = {}): ScreenedName {
  const plain = fold(
    text
      .normalize("NFKD")
      .replace(/[\p{M}\p{Cf}]+/gu, "")
      .toUpperCase(),
    LATIN_FOLD,
  );
  const foreign = /[^\P{L}A-Z]/u.test(plain);
  let tokens = fold(plain, LOOK_ALIKE)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((token) => token !== "");

  if (options.vessel) {
    const [first, second] = tokens;
    if (first === "M" && second === "V") tokens = tokens.slice(2);
    else if (first === "MV" || first === "MT" || first === "SS") tokens = tokens.slice(1);
  }
  const named = tokens.filter((token) => !LEGAL_FORMS.has(token));
  if (named.length > 0) tokens = named;

  return { tokens, spaced: tokens.join(" "), joined: tokens.join(""), foreign };
}

/**
 * The party a "to order" consignee names: "TO THE ORDER OF BANK C (HAMBURG)" names BANK C HAMBURG, and a
 * bare "TO ORDER" names nobody. Any other text is returned as it is.
 */
export function orderParty(name: ScreenedName): ScreenedName {
  const tokens = name.tokens;
  let at = 0;
  if (tokens[at] === "TO") at += 1;
  if (tokens[at] === "THE") at += 1;
  if (tokens[at] !== "ORDER") return name;
  at += 1;
  if (tokens[at] === "OF") at += 1;
  const rest = tokens.slice(at);
  return { tokens: rest, spaced: rest.join(" "), joined: rest.join(""), foreign: name.foreign };
}

/** The IMO ship number written in a text ("IMO 9999999", "IMO No. 9999999"), if there is one. */
export function imoNumberIn(text: string): string | undefined {
  return /\bIMO(?![A-Za-z])[^0-9A-Za-z]{0,3}(?:NO\b|NUMBER\b)?[^0-9A-Za-z]{0,3}(\d{7})(?!\d)/i.exec(
    text,
  )?.[1];
}
