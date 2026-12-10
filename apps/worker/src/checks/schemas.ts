/**
 * The extraction schemas as the worker uses them (issue #41, step 3). The schemas themselves are in
 * `@clearshade/shared` (`EXTRACTION_SCHEMAS`), where the rules engine and the API read them too; this
 * file adds what only the extraction needs: the schema to ask the model for, the kind of each field for
 * grounding, and the limits on what a model's answer may hold.
 */
import {
  EXTRACTION_FIELDS,
  EXTRACTION_LIST_FIELDS,
  EXTRACTION_SCHEMAS,
  MAX_LIST_ENTRIES,
  type DocumentType,
  type ExtractionField,
  type SuspectedInstructions,
} from "@clearshade/shared";

export const DOCUMENT_TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;

/** The structured-output schema for a document type. */
export function schemaFor<T extends DocumentType>(docType: T): (typeof EXTRACTION_SCHEMAS)[T] {
  return EXTRACTION_SCHEMAS[docType];
}

/**
 * How a field's value is compared with its quote (`ground.ts`):
 *  - `text`: the value is in the quote, ignoring case;
 *  - `amount`: the quote has a number equal to the value, a plain decimal;
 *  - `date`: the quote has a date equal to the value, `YYYY-MM-DD`;
 *  - `integer`: the quote has the same whole number.
 */
export type FieldKind = "text" | "amount" | "date" | "integer";

/** Every field that is not plain text. A field that is not named here is `text`. */
const KINDS: { readonly [T in DocumentType]: Readonly<Record<string, FieldKind>> } = {
  invoice: { issueDate: "date", totalAmount: "amount", quantity: "amount" },
  packing_list: {
    date: "date",
    quantity: "amount",
    packages: "integer",
    grossWeightKg: "amount",
    netWeightKg: "amount",
  },
  bill_of_lading: { shippedOnBoardDate: "date", packages: "integer", grossWeightKg: "amount" },
  lc_terms: {
    amount: "amount",
    amountTolerancePercent: "amount",
    latestShipmentDate: "date",
    expiryDate: "date",
    presentationPeriodDays: "integer",
  },
};

/** The kind of a field of a document type. Throws for a name the schema does not have. */
export function kindOf(docType: DocumentType, name: string): FieldKind {
  const single: readonly string[] = EXTRACTION_FIELDS[docType];
  const lists: readonly string[] = EXTRACTION_LIST_FIELDS[docType];
  if (!single.includes(name) && !lists.includes(name)) throw new Error(`${docType} has no field ${name}`);
  const kinds = KINDS[docType];
  return Object.hasOwn(kinds, name) ? (kinds[name] ?? "text") : "text";
}

/** One document as the model returns it, whatever its type. */
export type ModelExtraction = {
  suspectedInstructions: SuspectedInstructions;
} & Record<string, ExtractionField | ExtractionField[] | SuspectedInstructions>;

/**
 * Checks a model's answer against the schema of its document type, and that no list in it is longer
 * than `MAX_LIST_ENTRIES`. Returns undefined for anything else: such an answer is not cut to fit, it is
 * not used at all. Keys the schema does not have are dropped.
 */
export function parseModelExtraction(docType: DocumentType, output: unknown): ModelExtraction | undefined {
  const parsed = schemaFor(docType).safeParse(output);
  if (!parsed.success) return undefined;
  const data = parsed.data as ModelExtraction;
  if (data.suspectedInstructions.length > MAX_LIST_ENTRIES) return undefined;
  for (const name of EXTRACTION_LIST_FIELDS[docType]) {
    const list = data[name] as ExtractionField[];
    if (list.length > MAX_LIST_ENTRIES) return undefined;
  }
  return data;
}
