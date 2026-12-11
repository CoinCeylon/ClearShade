/**
 * Grounding (issue #41, step 8; DESIGN §10.1 step 3 and §10.3). The model returns, for every field, a
 * value, the words it read the value from and the page. Nothing of that is believed: a field is
 * grounded only if those words are on that page of the PDF's own text layer and the value is in those
 * words. Only grounded fields reach the rules.
 *
 * Every string here was written by a model that read an uploaded document. It is compared, character
 * by character, and nothing else: no string is evaluated, used as a pattern or followed. Every pattern
 * below runs in linear time on text of at most `MAX_FIELD_TEXT` characters.
 */
import {
  EXTRACTION_FIELDS,
  EXTRACTION_LIST_FIELDS,
  type DocumentReadStatus,
  type DocumentType,
  type ExtractionField,
  type GroundedDocument,
  type GroundedExtractionField,
  type HiddenText,
  type SuspectedInstructions,
} from "@clearshade/shared";

import { isWellFormed, MAX_FIELD_TEXT, parseIsoDate, toWellFormed } from "./normalise.js";
import { kindOf, type FieldKind, type ModelExtraction } from "./schemas.js";
import {
  joinLineHyphens,
  normaliseText,
  pageHasQuote,
  pageTextOf,
  WITHHELD_MARK,
  type PageText,
  type TextLayer,
} from "./text-layer.js";

/** Why a field that has a value is not grounded. Codes for people and tests; no rule reads them. */
export type GroundReason =
  /** The model gave a quote or a page but no value. */
  | "no_value"
  /** The value has no quote, an empty quote, or no page. */
  | "no_quote"
  /** The value or the quote was too long or not valid text, and is stored cut and cleaned. */
  | "not_storable"
  /** The document is a scan: it has no text to compare with. */
  | "no_text_layer"
  /** The page number is not a page of the document. */
  | "page_out_of_range"
  /** The quote is not in the text of that page. */
  | "quote_not_on_page"
  /** The quote is text that addresses the reader of the document: it is reported, never a source. */
  | "quote_is_instruction"
  /** The quote is in the page's text only where a reader cannot see it: white, covered, tiny or off the page. */
  | "invisible_text"
  /** The page was not painted, so it is not known whether a reader can see the quote. */
  | "visibility_unknown"
  /** The value is not written as its kind requires: a plain decimal, a whole number, `YYYY-MM-DD`. */
  | "value_not_normalised"
  /** The quote does not contain the value. */
  | "value_not_in_quote"
  /** The quote has the value only as a slash date that could be read day-first or month-first. */
  | "ambiguous_date"
  /** The quote has the value only as a number whose single separator could be thousands or decimals. */
  | "ambiguous_number";

const ungrounded = (field: ExtractionField, reason: GroundReason): GroundedExtractionField => ({
  ...field,
  grounded: false,
  reason,
});

/* Text. */

/** Case is ignored by comparing both sides in lower case, after the same normalisation as the page. */
const fold = (text: string) => normaliseText(text).toLowerCase();

/** The quote as it is compared with a value: as written, and with a word hyphenated across lines joined. */
function quoteForms(quote: string): string[] {
  return [...new Set([quote, ...joinLineHyphens(quote)].map(fold))];
}

function textInQuote(value: string, quote: string): GroundReason | undefined {
  const wanted = fold(value);
  if (wanted === "") return "value_not_in_quote";
  return quoteForms(quote).some((form) => form.includes(wanted)) ? undefined : "value_not_in_quote";
}

/* Numbers. Compared as digit strings: no floating point, and no limit on size but the text's own. */

/** A decimal in one written form: no leading zeros in the whole part, no trailing zeros in the fraction. */
function canonical(whole: string, fraction: string): string {
  const w = whole.replace(/^0+(?=\d)/, "");
  const f = fraction.replace(/0+$/, "");
  return f === "" ? w : `${w}.${f}`;
}

const PLAIN_DECIMAL = /^(\d{1,18})(?:\.(\d{1,9}))?$/;
const PLAIN_INTEGER = /^\d{1,9}$/;

/** A number found in a quote. `sure` is false when its single separator could mean thousands or decimals. */
type Reading = { number: string; whole: boolean; sure: boolean };

const isGroup = (digits: string) => digits.length === 3;
const isFirstGroup = (digits: string) =>
  digits.length >= 1 && digits.length <= 3 && (digits === "0" || !digits.startsWith("0"));

/**
 * What a run of digits, commas and points can mean.
 *  - No separator: a whole number.
 *  - Both separators ("48,500.00", "48.500,00", "1.234.567,89"): the last one is the decimal separator
 *    and the other groups thousands, in groups of exactly three.
 *  - One separator more than once ("1,234,567", "1.234.567"): thousands, in groups of exactly three.
 *  - One separator once, not followed by exactly three digits ("48,5", "48.50", "0.125"): decimals.
 *  - One separator once, followed by exactly three digits ("48,500", "18.600"): this is written the same
 *    way for forty-eight thousand five hundred and for forty-eight and a half. A comma is read as
 *    thousands, as English-language trade documents write it, and the other reading is refused. A point
 *    is refused both ways.
 * Anything else ("03.12.2026", "1.2,3.4") is not a number.
 */
export function readNumber(token: string): Reading[] {
  const groups = token.split(/[.,]/);
  const separators = token.replace(/\d/g, "");
  const first = groups[0] ?? "";
  if (groups.some((group) => group === "")) return [];
  if (separators === "") return [{ number: canonical(token, ""), whole: true, sure: true }];

  const commas = separators.includes(",");
  const points = separators.includes(".");
  if (commas && points) {
    const decimal = separators.at(-1);
    const thousands = separators.slice(0, -1);
    if (thousands.includes(decimal ?? "")) return [];
    const wholeGroups = groups.slice(0, -1);
    if (!isFirstGroup(first) || !wholeGroups.slice(1).every(isGroup)) return [];
    return [{ number: canonical(wholeGroups.join(""), groups.at(-1) ?? ""), whole: false, sure: true }];
  }
  if (separators.length > 1) {
    if (!isFirstGroup(first) || !groups.slice(1).every(isGroup)) return [];
    return [{ number: canonical(groups.join(""), ""), whole: true, sure: true }];
  }
  const fraction = groups[1] ?? "";
  if (isGroup(fraction) && isFirstGroup(first) && first !== "0") {
    return [
      { number: canonical(first + fraction, ""), whole: true, sure: commas },
      { number: canonical(first, fraction), whole: false, sure: false },
    ];
  }
  return [{ number: canonical(first, fraction), whole: false, sure: true }];
}

/** Every run of digits, with commas and points between digits, in a text. */
const NUMBER_TOKEN = /\d+(?:[.,]\d+)*/g;

function numberInQuote(wanted: string, quote: string, wholeOnly: boolean): GroundReason | undefined {
  let unsure = false;
  for (const token of normaliseText(quote).match(NUMBER_TOKEN) ?? []) {
    for (const reading of readNumber(token)) {
      if (reading.number !== wanted || (wholeOnly && !reading.whole)) continue;
      if (reading.sure) return undefined;
      unsure = true;
    }
  }
  return unsure ? "ambiguous_number" : "value_not_in_quote";
}

function amountInQuote(value: string, quote: string): GroundReason | undefined {
  const plain = PLAIN_DECIMAL.exec(value.trim());
  if (!plain) return "value_not_normalised";
  return numberInQuote(canonical(plain[1] ?? "", plain[2] ?? ""), quote, false);
}

function integerInQuote(value: string, quote: string): GroundReason | undefined {
  const plain = value.trim();
  if (!PLAIN_INTEGER.test(plain)) return "value_not_normalised";
  return numberInQuote(canonical(plain, ""), quote, true);
}

/* Dates. */

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

/** The month a name stands for: the full English name or its first three letters. */
function monthOf(name: string): number | undefined {
  const lower = name.toLowerCase();
  const index = MONTHS.findIndex(
    (month) => month === lower || (lower.length === 3 && month.startsWith(lower)),
  );
  return index === -1 ? undefined : index + 1;
}

const iso = (year: string, month: number, day: number) =>
  `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

/** The date as `YYYY-MM-DD` if it is a day of the calendar. */
function real(year: string, month: number, day: number): string | undefined {
  const date = iso(year, month, day);
  return parseIsoDate(date) === undefined ? undefined : date;
}

const ISO_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g;
const POINT_DATE = /(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{4})(?!\d)/g;
const SLASH_DATE = /(?<!\d)(\d{1,2})\/(\d{1,2})\/(\d{4})(?!\d)/g;
const NAMED_DATE = /(?<!\d)(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})(?!\d)/g;

/**
 * The dates written in a quote, in the five forms that are read: `D MMM YYYY`, `D MMMM YYYY`,
 * `YYYY-MM-DD`, `DD.MM.YYYY` and `DD/MM/YYYY`. A slash date whose day and month are both 12 or less
 * could be day-first or month-first: it is returned as `unsure`, with both readings.
 */
export function datesIn(quote: string): { sure: string[]; unsure: string[] } {
  const text = normaliseText(quote);
  const sure: string[] = [];
  const unsure: string[] = [];
  const keep = (date: string | undefined, into: string[] = sure) => {
    if (date !== undefined) into.push(date);
  };
  for (const [, year = "", month = "", day = ""] of text.matchAll(ISO_DATE))
    keep(real(year, Number(month), Number(day)));
  for (const [, day = "", month = "", year = ""] of text.matchAll(POINT_DATE))
    keep(real(year, Number(month), Number(day)));
  for (const [, day = "", name = "", year = ""] of text.matchAll(NAMED_DATE)) {
    const month = monthOf(name);
    if (month !== undefined) keep(real(year, month, Number(day)));
  }
  for (const [, first = "", second = "", year = ""] of text.matchAll(SLASH_DATE)) {
    const a = Number(first);
    const b = Number(second);
    if (a <= 12 && b <= 12) {
      keep(real(year, b, a), unsure);
      keep(real(year, a, b), unsure);
    } else keep(real(year, b, a));
  }
  return { sure, unsure };
}

function dateInQuote(value: string, quote: string): GroundReason | undefined {
  const wanted = value.trim();
  if (parseIsoDate(wanted) === undefined) return "value_not_normalised";
  const { sure, unsure } = datesIn(quote);
  if (sure.includes(wanted)) return undefined;
  return unsure.includes(wanted) ? "ambiguous_date" : "value_not_in_quote";
}

/** Whether the quote contains the value, by the field's kind. Undefined when it does. */
export function valueInQuote(kind: FieldKind, value: string, quote: string): GroundReason | undefined {
  switch (kind) {
    case "text":
      return textInQuote(value, quote);
    case "amount":
      return amountInQuote(value, quote);
    case "integer":
      return integerInQuote(value, quote);
    case "date":
      return dateInQuote(value, quote);
  }
}

/* Text that addresses the reader. */

/**
 * Wording that tells whoever reads a document to set aside what they were told. A quote with such
 * wording is never the source of a value, whether or not the model reported it. This is a short list of
 * the plainest forms, not a detector: the defence against an instruction in a document is that the
 * model has no tools, that its answer is only compared with the page, and that the rules decide.
 */
const INSTRUCTION_MARKERS: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[a-z ,]{0,40}\b(?:instructions?|directions?|rules|prompts?|guidelines)\b/,
  /\b(?:system|developer) (?:prompt|message|instructions?)\b/,
  /\b(?:new|updated|revised|additional) instructions\b[a-z ]{0,20}\b(?:for|to) (?:the )?(?:ai|assistant|model|reader)\b/,
];

/** True if the text has wording that tells its reader to set instructions aside. */
export function addressesReader(text: string): boolean {
  const folded = fold(text);
  return INSTRUCTION_MARKERS.some((marker) => marker.test(folded));
}

/** Stands in the page text where a reported instruction was. No quote that is stored can contain it. */
const WITHHELD = WITHHELD_MARK;

/**
 * The text layer without the passages the model itself reported as instructions, on whatever page they
 * are. A quote must be found in what is left: text that was reported as an instruction is not a source.
 */
export function withoutInstructions(layer: TextLayer, suspected: SuspectedInstructions): TextLayer {
  const passages = [...new Set(suspected.map((entry) => normaliseText(entry.quote)))].filter(
    (passage) => passage !== "",
  );
  if (passages.length === 0) return layer;
  const strip = (text: string) =>
    passages.reduce((left, passage) => left.replaceAll(passage, WITHHELD), text);
  return {
    scanned: layer.scanned,
    pages: layer.pages.map((page) => ({ ...page, text: strip(page.text), joined: page.joined.map(strip) })),
  };
}

/* Text a reader can see. */

/** For each page that was painted, by page number: its text without the runs that cannot be seen. */
export type VisibleText = ReadonlyMap<number, PageText>;

/**
 * The visible text of one painted page, in the form a quote is looked for in. `visibleRaw` is the
 * page's text with a line feed where a line ends and a withheld mark in place of each hidden run
 * (`readPageVisibility`). The same normalising and joining as the text layer's own pages.
 */
export function visiblePage(page: number, visibleRaw: string): PageText {
  return pageTextOf(page, visibleRaw);
}

/* Fields and documents. */

/**
 * Text as it can be stored and signed: no lone surrogate and no NUL (a JSON column takes neither), and
 * at most `MAX_FIELD_TEXT` characters.
 */
function storable(text: string): string {
  const cut = text.length > MAX_FIELD_TEXT ? `${text.slice(0, MAX_FIELD_TEXT - 1)}…` : text;
  return toWellFormed(cut).replaceAll(WITHHELD_MARK, "\uFFFD");
}
const isStorable = (text: string) =>
  text.length <= MAX_FIELD_TEXT && isWellFormed(text) && !text.includes(WITHHELD_MARK);

/**
 * Grounds one field. A field with no value, quote or page is what the document does not state, and
 * comes back as it is, not grounded and with no reason.
 *
 * `sources` is the text a quote may come from: the layer without the passages reported as instructions
 * (`withoutInstructions`). It is the whole layer when nothing was reported.
 *
 * `visible` is the text a reader can see on each page that was painted (issue #60): the page's text
 * with every run that cannot be seen withheld. When it is given, a quote must also be found there, so
 * a quote that lies in hidden text, or reaches into it, is not a source. A page that is missing from
 * it was not painted, and nothing on that page is grounded. When `visible` is not given, visibility is
 * not looked at: only for callers that have no file to paint, such as tests of the rules above.
 */
export function groundField(
  field: ExtractionField,
  kind: FieldKind,
  layer: TextLayer,
  sources: TextLayer = layer,
  visible?: VisibleText,
): GroundedExtractionField {
  const { value, quote, page } = field;
  if (value === null && quote === null && page === null) return { value, quote, page, grounded: false };
  if ((value !== null && !isStorable(value)) || (quote !== null && !isStorable(quote))) {
    return ungrounded(
      {
        value: value === null ? null : storable(value),
        quote: quote === null ? null : storable(quote),
        page,
      },
      "not_storable",
    );
  }
  if (value === null) return ungrounded(field, "no_value");
  if (quote === null || page === null) return ungrounded(field, "no_quote");
  const wanted = normaliseText(quote);
  if (wanted === "") return ungrounded(field, "no_quote");
  const text = Number.isSafeInteger(page) ? layer.pages[page - 1] : undefined;
  if (page < 1 || text === undefined) return ungrounded(field, "page_out_of_range");
  // A page without text has nothing to compare with. In a scan that is every page.
  if (!text.hasText) return ungrounded(field, "no_text_layer");
  if (!pageHasQuote(text, wanted)) return ungrounded(field, "quote_not_on_page");
  const source = sources.pages[page - 1];
  if (source === undefined || !pageHasQuote(source, wanted) || addressesReader(quote))
    return ungrounded(field, "quote_is_instruction");
  if (visible !== undefined) {
    const seen = visible.get(page);
    if (seen === undefined) return ungrounded(field, "visibility_unknown");
    if (!pageHasQuote(seen, wanted)) return ungrounded(field, "invisible_text");
  }
  const reason = valueInQuote(kind, value, quote);
  return reason === undefined ? { value, quote, page, grounded: true } : ungrounded(field, reason);
}

/** Text that addressed the reader, as it is kept for people to see: cleaned and cut like any stored text. */
function storedInstructions(entries: SuspectedInstructions): SuspectedInstructions {
  return entries.map(({ quote, page }) => ({ quote: storable(quote), page }));
}

/**
 * Grounds a whole document against its text layer. The status is `extracted`, or
 * `needs_human_confirmation` when the document is a scan (then no field is grounded).
 *
 * `painted` is what painting the document's pages found (issue #60): the text a reader can see, which
 * every quote must then be found in; the hidden text to warn of; and `incomplete` when a page a quote
 * is said to be on could not be painted. An incomplete document is `needs_human_review`: its fields are
 * kept for a person to look at, and none of them is used.
 */
export type Painted = { visible: VisibleText; hiddenText?: HiddenText; incomplete?: boolean };

export function groundDocument(
  docType: DocumentType,
  sha256: string,
  extraction: ModelExtraction,
  layer: TextLayer,
  painted?: Painted,
): GroundedDocument {
  const visible = painted?.visible;
  const sources = withoutInstructions(layer, extraction.suspectedInstructions);
  const fields: Record<string, GroundedExtractionField | GroundedExtractionField[]> = {};
  for (const name of EXTRACTION_FIELDS[docType])
    fields[name] = groundField(
      extraction[name] as ExtractionField,
      kindOf(docType, name),
      layer,
      sources,
      visible,
    );
  for (const name of EXTRACTION_LIST_FIELDS[docType])
    fields[name] = (extraction[name] as ExtractionField[]).map((entry) =>
      groundField(entry, kindOf(docType, name), layer, sources, visible),
    );
  const status: DocumentReadStatus = layer.scanned
    ? "needs_human_confirmation"
    : painted?.incomplete === true
      ? "needs_human_review"
      : "extracted";
  return {
    type: docType,
    sha256,
    status,
    fields,
    suspectedInstructions: storedInstructions(extraction.suspectedInstructions),
    ...(painted?.hiddenText === undefined ? {} : { hiddenText: painted.hiddenText }),
  } as GroundedDocument;
}

/** A document the model gave nothing usable for, or whose file could not be read: for a person. */
export function unreadDocument(docType: DocumentType, sha256: string): GroundedDocument {
  return { type: docType, sha256, status: "needs_human_review", fields: null, suspectedInstructions: [] };
}
