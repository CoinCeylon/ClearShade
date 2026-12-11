/**
 * What the document extraction (#41, DESIGN §10.1 steps 2 and 3) produces and the rules engine (#42) reads.
 *
 * Two layers:
 *  - the four `*Extraction` schemas are the structured output asked of the model, one per document type;
 *  - `CheckExtraction` is the same data after grounding, with each document's hash and read status.
 *
 * Every string in here was copied from an uploaded document or written by a model. It is untrusted data:
 * shown as text, compared by the rules, never interpreted.
 */
import { z } from "zod";

import { DocumentType } from "./check-report.js";
import { Hex32 } from "./primitives.js";

/** One value as the model returns it: the value, the exact words it was read from, and the page. */
export const ExtractionField = z.object({
  /** Normalised: ISO date, plain decimal, upper-case code. Null when the document does not state it. */
  value: z.string().nullable(),
  /** Exact text copied from the document. */
  quote: z.string().nullable(),
  /** 1-based. */
  page: z.number().int().nullable(),
});
export type ExtractionField = z.infer<typeof ExtractionField>;

/** Text in a document that tries to instruct its reader. Reported, never followed. */
export const SuspectedInstructions = z.array(z.object({ quote: z.string(), page: z.number().int() }));
export type SuspectedInstructions = z.infer<typeof SuspectedInstructions>;

/** The single-valued fields of each document type, in the order the model is asked for them. */
export const EXTRACTION_FIELDS = {
  invoice: [
    "invoiceNumber",
    "issueDate",
    "seller",
    "buyer",
    "currency",
    "totalAmount",
    "goodsDescription",
    "quantity",
    "quantityUnit",
    "lcNumber",
    "blNumber",
  ],
  packing_list: [
    "number",
    "date",
    "goodsDescription",
    "quantity",
    "quantityUnit",
    "packages",
    "grossWeightKg",
    "netWeightKg",
    "blNumber",
  ],
  bill_of_lading: [
    "blNumber",
    "carrierName",
    "shipper",
    "consignee",
    "notifyParty",
    "vessel",
    "voyage",
    "portOfLoading",
    "portOfDischarge",
    "shippedOnBoardDate",
    "goodsDescription",
    "packages",
    "grossWeightKg",
  ],
  lc_terms: [
    "lcNumber",
    "applicant",
    "beneficiary",
    "currency",
    "amount",
    "amountTolerancePercent",
    "aboutWording",
    "latestShipmentDate",
    "expiryDate",
    "presentationPeriodDays",
    "portOfLoading",
    "portOfDischarge",
    "goodsDescription",
    "consignee",
    "notifyParty",
  ],
} as const satisfies Record<DocumentType, readonly string[]>;

/** The repeated fields: a bill of lading lists container numbers and clauses. */
export const EXTRACTION_LIST_FIELDS = {
  invoice: [],
  packing_list: [],
  bill_of_lading: ["containerNumbers", "clauses"],
  lc_terms: [],
} as const satisfies Record<DocumentType, readonly string[]>;

export type ExtractionFieldName<T extends DocumentType> = (typeof EXTRACTION_FIELDS)[T][number];
export type ExtractionListName<T extends DocumentType> = (typeof EXTRACTION_LIST_FIELDS)[T][number];

/** A zod shape with the same schema under every name, keeping the names in the type. */
function shapeOf<const K extends readonly string[], F extends z.ZodType>(
  names: K,
  field: F,
): { [P in K[number]]: F } {
  return Object.fromEntries(names.map((name) => [name, field])) as { [P in K[number]]: F };
}

export const InvoiceExtraction = z.object({
  ...shapeOf(EXTRACTION_FIELDS.invoice, ExtractionField),
  suspectedInstructions: SuspectedInstructions,
});
export type InvoiceExtraction = z.infer<typeof InvoiceExtraction>;

export const PackingListExtraction = z.object({
  ...shapeOf(EXTRACTION_FIELDS.packing_list, ExtractionField),
  suspectedInstructions: SuspectedInstructions,
});
export type PackingListExtraction = z.infer<typeof PackingListExtraction>;

export const BillOfLadingExtraction = z.object({
  ...shapeOf(EXTRACTION_FIELDS.bill_of_lading, ExtractionField),
  containerNumbers: z.array(ExtractionField),
  clauses: z.array(ExtractionField),
  suspectedInstructions: SuspectedInstructions,
});
export type BillOfLadingExtraction = z.infer<typeof BillOfLadingExtraction>;

export const LcTermsExtraction = z.object({
  ...shapeOf(EXTRACTION_FIELDS.lc_terms, ExtractionField),
  suspectedInstructions: SuspectedInstructions,
});
export type LcTermsExtraction = z.infer<typeof LcTermsExtraction>;

/** The structured-output schema for each document type. */
export const EXTRACTION_SCHEMAS = {
  invoice: InvoiceExtraction,
  packing_list: PackingListExtraction,
  bill_of_lading: BillOfLadingExtraction,
  lc_terms: LcTermsExtraction,
} as const;

/** A field after grounding: `grounded` is true only if the quote is on that page and the value is in the quote. */
export const GroundedExtractionField = z.strictObject({
  value: z.string().nullable(),
  quote: z.string().nullable(),
  page: z.number().int().nullable(),
  grounded: z.boolean(),
  /** Why it is not grounded. For people; no rule reads it and it is not part of the signed report. */
  reason: z.string().optional(),
});
export type GroundedExtractionField = z.infer<typeof GroundedExtractionField>;

/**
 * How one document read:
 *  - `extracted`: the model answered and the PDF has a text layer;
 *  - `needs_human_review`: the model refused, its answer could not be parsed, or it could not be worked
 *    out which text of the document a reader can see (#60). No field of such a document is used;
 *  - `needs_human_confirmation`: a scanned PDF with no text layer, so nothing could be grounded.
 */
export const DocumentReadStatus = z.enum(["extracted", "needs_human_review", "needs_human_confirmation"]);
export type DocumentReadStatus = z.infer<typeof DocumentReadStatus>;

/** The most entries a repeated field may have. Nothing is cut silently: a longer list is refused. */
export const MAX_LIST_ENTRIES = 500;

/** The most snippets of hidden text a document carries, and the most characters of each. */
export const MAX_HIDDEN_TEXT_SNIPPETS = 5;
export const MAX_HIDDEN_TEXT_SNIPPET_LENGTH = 80;

/**
 * Text that is in a document's text layer but that a reader cannot see on the page: white or in the
 * colour of what is behind it, covered, too small to read, or drawn off the page (#60). Found by
 * painting the pages, not by the model. For people: a warning shown beside the report. It is not part
 * of the signed report, and no rule reads it.
 *
 * The snippets are text from an uploaded document that somebody chose to hide. They are shown as plain
 * text, never as markup, and are never given to a model.
 */
export const HiddenText = z
  .strictObject({
    /** True if any run of text that cannot be seen holds three or more letters. */
    found: z.boolean(),
    /** The pages such runs are on, 1-based, in order. */
    pages: z.array(z.number().int().min(1)).max(MAX_LIST_ENTRIES),
    /** Up to five of them, cut to 80 characters each. */
    snippets: z.array(z.string().max(MAX_HIDDEN_TEXT_SNIPPET_LENGTH)).max(MAX_HIDDEN_TEXT_SNIPPETS),
  })
  .refine((hidden) => hidden.found === hidden.pages.length > 0, {
    message: "found is true exactly when a page is named",
  })
  .refine((hidden) => hidden.found || hidden.snippets.length === 0, {
    message: "no snippets unless hidden text was found",
  });
export type HiddenText = z.infer<typeof HiddenText>;

function groundedDocument<T extends DocumentType, S extends z.ZodRawShape>(type: T, fields: S) {
  return z.strictObject({
    type: z.literal(type),
    /** SHA-256 of the uploaded file, computed by the platform when it was stored. */
    sha256: Hex32,
    status: DocumentReadStatus,
    /** Null when the model returned nothing for this document. */
    fields: z.strictObject(fields).nullable(),
    suspectedInstructions: SuspectedInstructions.max(MAX_LIST_ENTRIES),
    /** What painting the pages found. Absent for a document whose pages were not painted. */
    hiddenText: HiddenText.optional(),
  });
}

export const GroundedInvoice = groundedDocument(
  "invoice",
  shapeOf(EXTRACTION_FIELDS.invoice, GroundedExtractionField),
);
export const GroundedPackingList = groundedDocument(
  "packing_list",
  shapeOf(EXTRACTION_FIELDS.packing_list, GroundedExtractionField),
);
export const GroundedBillOfLading = groundedDocument("bill_of_lading", {
  ...shapeOf(EXTRACTION_FIELDS.bill_of_lading, GroundedExtractionField),
  containerNumbers: z.array(GroundedExtractionField).max(MAX_LIST_ENTRIES),
  clauses: z.array(GroundedExtractionField).max(MAX_LIST_ENTRIES),
});
export const GroundedLcTerms = groundedDocument(
  "lc_terms",
  shapeOf(EXTRACTION_FIELDS.lc_terms, GroundedExtractionField),
);

export const GroundedDocument = z.discriminatedUnion("type", [
  GroundedInvoice,
  GroundedPackingList,
  GroundedBillOfLading,
  GroundedLcTerms,
]);
export type GroundedDocument = z.infer<typeof GroundedDocument>;

/** The grounded extraction of one check: the input of the rules engine. At most one document per type. */
export const CheckExtraction = z.strictObject({
  /** The model that answered, as the report will name it. */
  model: z.string().min(1).max(100),
  documents: z
    .array(GroundedDocument)
    .max(4)
    .refine((documents) => new Set(documents.map((d) => d.type)).size === documents.length, {
      message: "at most one document of each type",
    }),
});
export type CheckExtraction = z.infer<typeof CheckExtraction>;
