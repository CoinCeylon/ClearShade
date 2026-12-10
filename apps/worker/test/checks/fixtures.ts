/*
 * Grounded extractions as #41 will produce them for its fixture documents. Everything is fictional:
 * Demo Tea Exporters (Colombo) sells to Demo Importer GmbH (Hamburg) under an LC issued by Bank C
 * (Hamburg), and Demo Ocean Line issues B/L CS-DOL-000123. No model was called to make these.
 */
import {
  CheckExtraction,
  docCommitmentFromPdf,
  fromHex,
  hex,
  sha256,
  utf8,
  type DocumentReadStatus,
  type DocumentType,
  type GroundedExtractionField,
} from "@clearshade/shared";

import { fileURLToPath } from "node:url";

import { CheckerKey } from "../../src/checks/checker-key.js";
import {
  createRuleContext,
  type Rule,
  type RuleResult,
  type TitleFacts,
} from "../../src/checks/rules/index.js";
import type { SanctionsList } from "../../src/checks/sanctions/match.js";
import { loadSanctionsList } from "../../src/checks/sanctions/snapshot.js";

export type Field = GroundedExtractionField;

/** A grounded field: the value, the words it was read from (the value itself by default) and the page. */
export const g = (value: string, quote: string = value, page = 1): Field => ({
  value,
  quote,
  page,
  grounded: true,
});
/** A field the document does not state. */
export const absent: Field = { value: null, quote: null, page: null, grounded: false };
/** A value the model gave that is not in the document's text. */
export const ungrounded = (value: string, quote: string | null = value): Field => ({
  value,
  quote,
  page: quote === null ? null : 1,
  grounded: false,
  reason: "quote not found on the page",
});

/** A stand-in for the bytes of the carrier-issued B/L PDF. */
export const BL_PDF = utf8("%PDF-1.7 fictional bill of lading CS-DOL-000123 issued by Demo Ocean Line");
export const DOC_SALT = "02".repeat(32);
export const TITLE_ID = "5e".repeat(32);

export const TITLE: TitleFacts = {
  vessel: "Demo Voyager",
  voyage: "048W",
  docSalt: DOC_SALT,
  docCommitment: hex(docCommitmentFromPdf(fromHex(DOC_SALT), BL_PDF)),
};

/** 9 days after the shipped-on-board date of the consistent set. */
export const NOW = new Date("2026-12-12T08:00:00.000Z");
export const PRESENTATION_DATE = "2026-12-12";

/** The test checker key: 32 bytes of 0x01. Fixed and public, so it signs nothing real. */
export const TEST_KEY = CheckerKey.fromSeed(new Uint8Array(32).fill(1));

/** The fictional sanctions snapshot kept with the worker: made-up entries, for tests and the demo only. */
export const FICTIONAL_MANIFEST = fileURLToPath(
  new URL("../../data/sanctions/fictional/manifest.json", import.meta.url),
);
export const SANCTIONS: SanctionsList = loadSanctionsList(FICTIONAL_MANIFEST);
export const LISTS_VERSION = "fictional-2026-12-01";

const fileHash = (name: string) => hex(sha256(utf8(`fictional ${name}`)));

/** The consistent set: every rule passes on 2026-12-12. */
export function consistent(): CheckExtraction {
  return CheckExtraction.parse({
    model: "claude-opus-5-5",
    documents: [
      {
        type: "invoice",
        sha256: fileHash("invoice"),
        status: "extracted",
        suspectedInstructions: [],
        fields: {
          invoiceNumber: g("INV-2026-0042", "Invoice No. INV-2026-0042"),
          issueDate: g("2026-12-02", "Date: 2 December 2026"),
          seller: g("Demo Tea Exporters (Pvt) Ltd", "Seller: Demo Tea Exporters (Pvt) Ltd, Colombo"),
          buyer: g("Demo Importer GmbH", "Buyer: Demo Importer GmbH, Hamburg"),
          currency: g("USD", "TOTAL USD 48,500.00"),
          totalAmount: g("48500.00", "TOTAL USD 48,500.00"),
          goodsDescription: g("1,200 cartons of Ceylon black tea, grade BOP"),
          quantity: g("1200", "Quantity: 1,200 cartons"),
          quantityUnit: g("CARTONS", "Quantity: 1,200 cartons"),
          lcNumber: g("LC-BC-2026-0917", "L/C No. LC-BC-2026-0917"),
          blNumber: g("CS-DOL-000123", "B/L No. CS-DOL-000123"),
        },
      },
      {
        type: "packing_list",
        sha256: fileHash("packing list"),
        status: "extracted",
        suspectedInstructions: [],
        fields: {
          number: g("PL-2026-0042", "Packing List No. PL-2026-0042"),
          date: g("2026-12-02", "Date: 2 December 2026"),
          goodsDescription: g("Ceylon black tea, grade BOP"),
          quantity: g("1200", "Total: 1,200 cartons"),
          quantityUnit: g("cartons", "Total: 1,200 cartons"),
          packages: g("1200", "Packages: 1,200"),
          grossWeightKg: g("18600", "Gross weight: 18,600 kg"),
          netWeightKg: g("18000", "Net weight: 18,000 kg"),
          blNumber: g("CS-DOL-000123", "B/L: CS-DOL-000123"),
        },
      },
      {
        type: "bill_of_lading",
        sha256: hex(sha256(BL_PDF)),
        status: "extracted",
        suspectedInstructions: [],
        fields: {
          blNumber: g("CS-DOL-000123", "Bill of Lading No. CS-DOL-000123"),
          carrierName: g("Demo Ocean Line"),
          shipper: g("Demo Tea Exporters (Pvt) Ltd"),
          consignee: g("TO THE ORDER OF BANK C", "Consignee: TO THE ORDER OF BANK C"),
          notifyParty: g("Demo Importer GmbH", "Notify party: Demo Importer GmbH, Hamburg"),
          vessel: g("MV Demo Voyager", "Vessel: MV Demo Voyager"),
          voyage: g("048W", "Voyage: 048W"),
          portOfLoading: g("Colombo, Sri Lanka", "Port of loading: Colombo, Sri Lanka"),
          portOfDischarge: g("Hamburg", "Port of discharge: Hamburg"),
          shippedOnBoardDate: g("2026-12-03", "Shipped on board 3 December 2026"),
          goodsDescription: g("SAID TO CONTAIN 1,200 CARTONS CEYLON BLACK TEA"),
          packages: g("1200", "1,200 CARTONS"),
          grossWeightKg: g("18600.0", "Gross weight 18,600.0 KGS"),
          containerNumbers: [g("CSQU3054383")],
          clauses: [g("SAID TO CONTAIN 1,200 CARTONS"), g("SHIPPER'S LOAD AND COUNT")],
        },
      },
      {
        type: "lc_terms",
        sha256: fileHash("LC terms"),
        status: "extracted",
        suspectedInstructions: [],
        fields: {
          lcNumber: g("LC-BC-2026-0917", "Documentary credit number: LC-BC-2026-0917"),
          applicant: g("Demo Importer GmbH", "Applicant: Demo Importer GmbH"),
          beneficiary: g(
            "DEMO TEA EXPORTERS PRIVATE LIMITED",
            "Beneficiary: DEMO TEA EXPORTERS PRIVATE LIMITED",
          ),
          currency: g("USD", "Amount: USD 48,500.00"),
          amount: g("48500.00", "Amount: USD 48,500.00"),
          amountTolerancePercent: absent,
          aboutWording: absent,
          latestShipmentDate: g("2026-12-10", "Latest date of shipment: 10 December 2026"),
          expiryDate: g("2026-12-31", "Date of expiry: 31 December 2026"),
          presentationPeriodDays: absent,
          portOfLoading: g("COLOMBO", "Port of loading: COLOMBO"),
          portOfDischarge: g("HAMBURG, GERMANY", "Port of discharge: HAMBURG, GERMANY"),
          goodsDescription: g("CEYLON BLACK TEA, GRADE BOP"),
          consignee: g("To the order of Bank C"),
          notifyParty: g("DEMO IMPORTER GMBH", "Notify: DEMO IMPORTER GMBH"),
        },
      },
    ],
  });
}

type Loose = {
  model: string;
  documents: {
    type: DocumentType;
    sha256: string;
    status: DocumentReadStatus;
    suspectedInstructions: { quote: string; page: number }[];
    fields: Record<string, Field | Field[]> | null;
  }[];
};

function edit(extraction: CheckExtraction, change: (loose: Loose) => void): CheckExtraction {
  const copy = structuredClone(extraction) as unknown as Loose;
  change(copy);
  return CheckExtraction.parse(copy);
}

function documentOf(loose: Loose, type: DocumentType) {
  const document = loose.documents.find((d) => d.type === type);
  if (!document) throw new Error(`the fixture has no ${type}`);
  return document;
}

/** A copy with one field replaced. `name` may be a list field, with an array of fields. */
export function withField(
  extraction: CheckExtraction,
  type: DocumentType,
  name: string,
  value: Field | Field[],
): CheckExtraction {
  return edit(extraction, (loose) => {
    const fields = documentOf(loose, type).fields;
    if (fields === null || !Object.hasOwn(fields, name))
      throw new Error(`the fixture has no ${type}.${name}`);
    fields[name] = value;
  });
}

/** A copy with several fields replaced: `[type, name, field]` each. */
export function withFields(
  extraction: CheckExtraction,
  changes: readonly (readonly [DocumentType, string, Field | Field[]])[],
): CheckExtraction {
  return changes.reduce((acc, [type, name, value]) => withField(acc, type, name, value), extraction);
}

/** A copy with one document's read status changed. */
export function withStatus(extraction: CheckExtraction, type: DocumentType, status: DocumentReadStatus) {
  return edit(extraction, (loose) => {
    documentOf(loose, type).status = status;
  });
}

/** A copy with one document's file hash changed (a different upload). */
export function withSha256(extraction: CheckExtraction, type: DocumentType, sha: string) {
  return edit(extraction, (loose) => {
    documentOf(loose, type).sha256 = sha;
  });
}

/** A copy in which the model returned nothing for one document. */
export function refused(extraction: CheckExtraction, type: DocumentType) {
  return edit(extraction, (loose) => {
    const document = documentOf(loose, type);
    document.status = "needs_human_review";
    document.fields = null;
  });
}

/** A copy without one document. */
export function without(extraction: CheckExtraction, type: DocumentType) {
  return edit(extraction, (loose) => {
    loose.documents = loose.documents.filter((d) => d.type !== type);
  });
}

/** The over-amount set: the same documents with an invoice total above the LC amount. */
export function overAmount(): CheckExtraction {
  return withSha256(
    withField(consistent(), "invoice", "totalAmount", g("51500.00", "TOTAL USD 51,500.00")),
    "invoice",
    fileHash("invoice over the LC amount"),
  );
}

/** Runs one rule on an extraction. */
export function run(
  rule: Rule,
  extraction: CheckExtraction,
  options: { presentationDate?: string; title?: TitleFacts; sanctions?: SanctionsList | null } = {},
): RuleResult {
  return rule(
    createRuleContext({
      extraction,
      presentationDate: options.presentationDate ?? PRESENTATION_DATE,
      title: options.title ?? TITLE,
      sanctions: options.sanctions === undefined ? SANCTIONS : options.sanctions,
    }),
  );
}

/** Every single-valued field of the fixture, as `[type, name]`. */
export function everyField(extraction: CheckExtraction): [DocumentType, string][] {
  return extraction.documents.flatMap((document) =>
    Object.entries(document.fields ?? {})
      .filter(([, value]) => !Array.isArray(value))
      .map(([name]): [DocumentType, string] => [document.type, name]),
  );
}

/**
 * The three ways a field a rule needs can be unusable: the model's value is not in the text, the document
 * does not state it, or the whole document is a scan. Each must give `needs_review` and name the field.
 */
export function unusable(type: DocumentType, name: string): [string, CheckExtraction][] {
  return [
    ["not grounded", withField(consistent(), type, name, ungrounded("ANYTHING AT ALL"))],
    ["not stated", withField(consistent(), type, name, absent)],
    ["in a scanned document", withStatus(consistent(), type, "needs_human_confirmation")],
    ["in a document the model did not read", refused(consistent(), type)],
    ["in a document that was not uploaded", without(consistent(), type)],
  ];
}
