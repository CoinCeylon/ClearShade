/**
 * Normalisation for the rules (issue #42): party names, ports, money in minor units, UTC calendar dates.
 *
 * Every input is text copied from a document or written by a model. These functions only compare and
 * parse it: nothing is evaluated, no locale or time zone of the machine is read, no floating-point maths
 * touches money, and every regular expression runs in linear time. A value that cannot be read gives
 * `undefined`, and the rule that asked says `needs_review`: nothing here guesses.
 */

/** Runs of anything that is not a letter, a combining mark or a digit, in any script. */
const NOT_WORD = /[^\p{L}\p{M}\p{N}]+/u;

/**
 * The words of a text: NFKC, upper case, split at punctuation, symbols, spaces, control and format
 * characters. Letters of different scripts stay different: Cyrillic "О" is not Latin "O".
 */
export function words(text: string): string[] {
  return text
    .normalize("NFKC")
    .toUpperCase()
    .split(NOT_WORD)
    .filter((word) => word !== "");
}

/** Legal suffixes that are one word. */
const SUFFIX: Readonly<Record<string, string>> = { LIMITED: "LTD", PRIVATE: "PVT" };
/** The long form of GmbH, with and without the umlaut. */
const GMBH_LONG = [
  ["GESELLSCHAFT", "MIT", "BESCHRÄNKTER", "HAFTUNG"],
  ["GESELLSCHAFT", "MIT", "BESCHRANKTER", "HAFTUNG"],
  ["GESELLSCHAFT", "MIT", "BESCHRAENKTER", "HAFTUNG"],
] as const;

function unifySuffixes(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const long = GMBH_LONG.find((phrase) => phrase.every((word, offset) => tokens[i + offset] === word));
    if (long) {
      out.push("GMBH");
      i += long.length - 1;
      continue;
    }
    const token = tokens[i] ?? "";
    out.push(Object.hasOwn(SUFFIX, token) ? (SUFFIX[token] ?? token) : token);
  }
  return out;
}

/**
 * A party name in the form the rules show: upper case, punctuation removed, legal suffixes unified
 * (LIMITED to LTD, PRIVATE to PVT, the long form of GmbH to GMBH). Undefined if no letter or digit is left.
 */
export function normalisePartyName(name: string): string | undefined {
  const tokens = unifySuffixes(words(name));
  return tokens.length === 0 ? undefined : tokens.join(" ");
}

/**
 * The key two party names are compared by: the normalised name without its spaces, so that
 * "A.B.C. Trading (Pvt) Ltd." and "ABC TRADING PRIVATE LIMITED" are one party.
 */
export function partyKey(name: string): string | undefined {
  return normalisePartyName(name)?.replaceAll(" ", "");
}

/** Plain text compared without case, punctuation or spacing. Undefined if no letter or digit is left. */
export function textKey(text: string): string | undefined {
  const key = words(text).join("");
  return key === "" ? undefined : key;
}

/**
 * A port as its comma-separated parts, each without case, punctuation or spacing: "Colombo, Sri Lanka"
 * is ["COLOMBO", "SRILANKA"]. Brackets separate like commas. Undefined if nothing is left.
 */
export function portParts(port: string): string[] | undefined {
  const parts = port
    .normalize("NFKC")
    .split(/[,()]/u)
    .map((part) => words(part).join(""))
    .filter((part) => part !== "");
  return parts.length === 0 ? undefined : parts;
}

/**
 * Two ports are the same when all their parts are equal, or when the place names are equal and one side
 * gives the place alone: "COLOMBO, SRI LANKA" matches "COLOMBO". Two different qualifiers do not match.
 */
export function samePort(a: readonly string[], b: readonly string[]): boolean {
  if (a[0] === undefined || a[0] !== b[0]) return false;
  if (a.length === 1 || b.length === 1) return true;
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

/** A vessel name without a leading ship-type prefix (MV, M/V, MT, MS, SS). */
export function vesselKey(vessel: string): string | undefined {
  const tokens = words(vessel);
  const [first, second] = tokens;
  let skip = 0;
  if (first !== undefined && ["MV", "MT", "MS", "SS"].includes(first)) skip = 1;
  else if (
    (first === "M" && (second === "V" || second === "T" || second === "S")) ||
    (first === "S" && second === "S")
  )
    skip = 2;
  const rest = tokens.slice(skip);
  const key = (rest.length > 0 ? rest : tokens).join("");
  return key === "" ? undefined : key;
}

/** A unit of quantity: upper case, punctuation removed, a plural "S" dropped ("CARTONS" is "CARTON"). */
export function unitKey(unit: string): string | undefined {
  const key = words(unit).join("");
  if (key === "") return undefined;
  return key.length > 2 && key.endsWith("S") ? key.slice(0, -1) : key;
}

const STOP_WORDS: ReadonlySet<string> = new Set([
  "A",
  "AN",
  "AND",
  "AS",
  "AT",
  "BY",
  "FOR",
  "FROM",
  "IN",
  "OF",
  "ON",
  "OR",
  "PER",
  "THE",
  "TO",
  "WITH",
]);

/** The words of a goods description that carry meaning: everything but a short list of joining words. */
export function significantWords(text: string): string[] {
  return [...new Set(words(text).filter((word) => !STOP_WORDS.has(word)))];
}

/** Words that declare defective goods or packaging on a bill of lading (UCP 600 art. 27). */
export const DEFECT_TERMS = [
  "DAMAGED",
  "TORN",
  "WET",
  "STAINED",
  "BROKEN",
  "LEAKING",
  "RUSTY",
  "INSUFFICIENT PACKING",
] as const;

/** The defect terms found in a clause, as whole words. "SAID TO CONTAIN" and "SHIPPER'S LOAD AND COUNT" have none. */
export function defectTermsIn(clause: string): string[] {
  const spaced = ` ${words(clause).join(" ")} `;
  return DEFECT_TERMS.filter((term) => spaced.includes(` ${term} `));
}

/* Numbers. Plain decimals only: ASCII digits, an optional point, no sign, separator or exponent. */

const PLAIN_DECIMAL = /^(\d{1,18})(?:\.(\d{1,9}))?$/;

/**
 * A plain decimal as an integer scaled by 10^`scale`. Undefined for anything else, including a grouped
 * number ("48,500.00"), a decimal comma, a sign, an exponent, digits of another script, or more
 * non-zero decimal places than `scale` holds.
 */
export function parseDecimal(text: string, scale: number): bigint | undefined {
  const match = PLAIN_DECIMAL.exec(text.trim());
  if (!match) return undefined;
  const whole = match[1] ?? "";
  const fraction = match[2] ?? "";
  if (fraction.length > scale && /[^0]/.test(fraction.slice(scale))) return undefined;
  return BigInt(whole + fraction.slice(0, scale).padEnd(scale, "0"));
}

/**
 * A quantity or weight as an integer scaled by 10^6. Besides what `parseDecimal` refuses, this refuses
 * one to three digits followed by exactly three decimal places ("18.600"): that is how a point-grouped
 * 18,600 is written, and the two cannot be told apart.
 */
export function parseQuantity(text: string): bigint | undefined {
  return /^\d{1,3}\.\d{3}$/.test(text.trim()) ? undefined : parseDecimal(text, 6);
}

/** A whole number of at most nine digits. */
export function parseInteger(text: string): number | undefined {
  const trimmed = text.trim();
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : undefined;
}

/** An ISO 4217 code: three ASCII letters, upper-cased. */
export function normaliseCurrency(text: string): string | undefined {
  const code = text.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

/** Currencies whose minor unit is not a hundredth (ISO 4217). */
const MINOR_DIGITS: Readonly<Record<string, number>> = {
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
};

/** Decimal places of a currency's minor unit: 2 unless ISO 4217 says otherwise. */
export function minorDigits(currency: string): number {
  return Object.hasOwn(MINOR_DIGITS, currency) ? (MINOR_DIGITS[currency] ?? 2) : 2;
}

/**
 * An amount in the currency's minor units (cents for USD). Undefined if it is not a plain decimal with at
 * most the currency's decimal places. Extra places are refused even when they are zeros: "51.500" in US
 * dollars is more likely fifty-one thousand five hundred, grouped with a point, than fifty-one and a half.
 */
export function minorUnits(amount: string, currency: string): bigint | undefined {
  const digits = minorDigits(currency);
  const places = /\.(\d+)$/.exec(amount.trim())?.[1]?.length ?? 0;
  return places > digits ? undefined : parseDecimal(amount, digits);
}

/** "USD 48,500.00" from minor units. Written out by hand: no locale data is read. */
export function formatMoney(minor: bigint, currency: string): string {
  const digits = minorDigits(currency);
  const text = minor.toString().padStart(digits + 1, "0");
  const whole = text.slice(0, text.length - digits).replace(/\B(?=(\d{3})+$)/g, ",");
  const fraction = digits === 0 ? "" : `.${text.slice(text.length - digits)}`;
  return `${currency} ${whole}${fraction}`;
}

const PERCENT_SCALE = 4;

/** A percentage from 0 to 100 as an integer scaled by 10^4 ("5" is 50000). A trailing "%" is allowed. */
export function parsePercent(text: string): bigint | undefined {
  const scaled = parseDecimal(text.trim().replace(/\s?%$/, ""), PERCENT_SCALE);
  return scaled === undefined || scaled > 100n * 10n ** BigInt(PERCENT_SCALE) ? undefined : scaled;
}

/** A scaled percentage as text without trailing zeros: 50000 is "5", 52500 is "5.25". */
export function formatPercent(percentScaled: bigint): string {
  const unit = 10n ** BigInt(PERCENT_SCALE);
  const fraction = (percentScaled % unit).toString().padStart(PERCENT_SCALE, "0").replace(/0+$/, "");
  return fraction === "" ? `${percentScaled / unit}` : `${percentScaled / unit}.${fraction}`;
}

/** amount ≤ limit × (1 + percent/100), in integers. `percentScaled` comes from `parsePercent`. */
export function withinTolerance(amount: bigint, limit: bigint, percentScaled: bigint): boolean {
  const one = 100n * 10n ** BigInt(PERCENT_SCALE);
  return amount * one <= limit * (one + percentScaled);
}

/* Dates. A date is a UTC calendar day, held as the number of days since 1970-01-01. */

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The day number of a `YYYY-MM-DD` date. Undefined for anything else, including a date that does not exist. */
export function parseIsoDate(text: string): number | undefined {
  const match = ISO_DATE.exec(text.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2200) return undefined;
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day)
    return undefined;
  return at.getTime() / DAY_MS;
}

/** `YYYY-MM-DD` for a day number. */
export function formatDay(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The UTC calendar date of an instant, `YYYY-MM-DD`. The machine's time zone plays no part. */
export function utcDateOf(instant: Date): string {
  const ms = instant.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("utcDateOf: not a valid instant");
  const date = instant.toISOString().slice(0, 10);
  if (parseIsoDate(date) === undefined)
    throw new RangeError("utcDateOf: instant is outside the supported years");
  return date;
}

/* Text shown in a rule's detail. */

const SHOWN = 80;
/** Control, format, private-use and unassigned characters, and lone surrogates. */
const UNPRINTABLE = /\p{C}+/gu;

/**
 * Document text as it is quoted in a rule's detail: one line, no control or format characters (so no
 * bidirectional overrides), at most 80 characters. Always well-formed Unicode.
 */
export function show(text: string): string {
  const cleaned = text
    .slice(0, SHOWN * 8)
    .replace(UNPRINTABLE, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const characters = Array.from(cleaned);
  const cut = characters.length > SHOWN || text.length > SHOWN * 8;
  return `"${characters.slice(0, SHOWN).join("")}${cut ? "…" : ""}"`;
}

/** The longest value or quote a rule reads or a report carries (a full SWIFT goods field is 6,500 characters). */
export const MAX_FIELD_TEXT = 8000;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATES = new RegExp(LONE_SURROGATE.source, "g");

/** True if the string has no lone surrogate, so it has a UTF-8 and a canonical JSON form. */
export function isWellFormed(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/** The string with each lone surrogate replaced by U+FFFD. */
export function toWellFormed(text: string): string {
  return text.replace(LONE_SURROGATES, "\uFFFD");
}
