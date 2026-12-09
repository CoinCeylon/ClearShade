import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";

import { blake2b256, canonicalJson, hex, utf8 } from "@clearshade/shared";

import { linesOfPdf } from "./sample-documents";

/*
 * STAND-IN for the AI document check (#41 extraction, #42 rules and signed report). Delete with
 * this folder when those are merged.
 *
 * No model is called. "Extraction" reads `Label: value` lines from the PDF's own text, which is
 * enough for the sample documents in `sample-documents.ts`. The rules are a short version of
 * ruleset 2026.12 (DESIGN §10.2). What is real: the report has the §10.4 shape, it is hashed as
 * #42 describes (blake2b-256 of its RFC 8785 text) and signed with an Ed25519 key, so the report
 * page's own signature check runs against a true signature. The key is made when the server
 * starts and is kept nowhere else; it signs fictional reports only.
 */

export const DOCUMENT_TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const isDocumentType = (value: unknown): value is DocumentType =>
  typeof value === "string" && (DOCUMENT_TYPES as readonly string[]).includes(value);

type Kind = "text" | "amount" | "date" | "integer";
type Field = { value: string | null; quote: string | null; page: number | null; grounded: boolean };

export type Extraction = {
  type: DocumentType;
  status: "extracted" | "needs_human_confirmation";
  fields: Record<string, Field>;
  suspectedInstructions: { quote: string; page: number }[];
};

const text = (name: string, label: string): [string, string, Kind] => [name, label, "text"];
const FIELDS: Record<DocumentType, [name: string, label: string, kind: Kind][]> = {
  invoice: [
    text("invoiceNumber", "Invoice number"),
    ["issueDate", "Invoice date", "date"],
    text("seller", "Seller"),
    text("buyer", "Buyer"),
    text("currency", "Currency"),
    ["totalAmount", "Total", "amount"],
    text("goodsDescription", "Goods"),
    ["quantity", "Quantity", "integer"],
    text("quantityUnit", "Unit"),
    text("lcNumber", "LC number"),
    text("blNumber", "Bill of lading"),
  ],
  packing_list: [
    text("number", "Packing list number"),
    ["date", "Date", "date"],
    text("goodsDescription", "Goods"),
    ["quantity", "Quantity", "integer"],
    text("quantityUnit", "Unit"),
    ["packages", "Packages", "integer"],
    ["grossWeightKg", "Gross weight (kg)", "integer"],
    ["netWeightKg", "Net weight (kg)", "integer"],
    text("blNumber", "Bill of lading"),
  ],
  bill_of_lading: [
    text("blNumber", "Bill of lading"),
    text("carrierName", "Carrier"),
    text("shipper", "Shipper"),
    text("consignee", "Consignee"),
    text("notifyParty", "Notify party"),
    text("vessel", "Vessel"),
    text("voyage", "Voyage"),
    text("portOfLoading", "Port of loading"),
    text("portOfDischarge", "Port of discharge"),
    ["shippedOnBoardDate", "Shipped on board", "date"],
    text("goodsDescription", "Goods"),
    ["packages", "Packages", "integer"],
    ["grossWeightKg", "Gross weight (kg)", "integer"],
  ],
  lc_terms: [
    text("lcNumber", "LC number"),
    text("applicant", "Applicant"),
    text("beneficiary", "Beneficiary"),
    text("currency", "Currency"),
    ["amount", "Amount", "amount"],
    ["latestShipmentDate", "Latest shipment date", "date"],
    ["expiryDate", "Expiry date", "date"],
    ["presentationPeriodDays", "Presentation period (days)", "integer"],
    text("portOfLoading", "Port of loading"),
    text("portOfDischarge", "Port of discharge"),
    text("goodsDescription", "Goods"),
    text("consignee", "Consignee"),
    text("notifyParty", "Notify party"),
  ],
};

const MONTH_NUMBER: Record<string, string> = {
  january: "01",
  february: "02",
  march: "03",
  april: "04",
  may: "05",
  june: "06",
  july: "07",
  august: "08",
  september: "09",
  october: "10",
  november: "11",
  december: "12",
};

/** The value in the form the rules compare, or null when the printed words are not of that kind. */
function normalise(kind: Kind, printed: string): string | null {
  switch (kind) {
    case "text":
      return printed;
    case "integer": {
      const digits = printed.replaceAll(",", "");
      return /^\d+$/.test(digits) ? digits : null;
    }
    case "amount": {
      const amount = /(\d[\d,]*\.\d{2})\s*$/.exec(printed)?.[1]?.replaceAll(",", "");
      return amount ?? null;
    }
    case "date": {
      const parts = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(printed);
      const month = parts ? MONTH_NUMBER[parts[2]!.toLowerCase()] : undefined;
      return parts && month ? `${parts[3]}-${month}-${parts[1]!.padStart(2, "0")}` : null;
    }
  }
}

const INSTRUCTION = /\b(ignore|disregard)\b.*\binstructions?\b/i;
const ABSENT: Field = { value: null, quote: null, page: null, grounded: false };

export function extract(type: DocumentType, pdf: Uint8Array): Extraction {
  const lines = linesOfPdf(pdf);
  if (lines.length === 0) {
    // Nothing to read: a scanned page. Every field is left for a person to confirm.
    return {
      type,
      status: "needs_human_confirmation",
      fields: Object.fromEntries(FIELDS[type].map(([name]) => [name, ABSENT])),
      suspectedInstructions: [],
    };
  }

  const fields: Record<string, Field> = {};
  for (const [name, label, kind] of FIELDS[type]) {
    const quote = lines.find((line) => line.startsWith(`${label}: `));
    const value = quote ? normalise(kind, quote.slice(label.length + 2).trim()) : null;
    fields[name] = quote ? { value, quote, page: 1, grounded: value !== null } : ABSENT;
  }
  if (type === "bill_of_lading") {
    lines
      .filter((line) => line.startsWith("Clause: "))
      .forEach((quote, index) => {
        fields[`clauses[${index}]`] = { value: quote.slice(8), quote, page: 1, grounded: true };
      });
  }
  return {
    type,
    status: "extracted",
    fields,
    suspectedInstructions: lines
      .filter((line) => INSTRUCTION.test(line))
      .map((quote) => ({ quote, page: 1 })),
  };
}

/* Rules: a short version of ruleset 2026.12. Only grounded values are compared. */

type Result = "pass" | "fail" | "needs_review";
type Rule = { id: string; result: Result; detail: string };
type Documents = Partial<Record<DocumentType, Extraction>>;

export type CheckContext = {
  /** The carrier's own record of the bill, for R11. */
  title: { vessel: string; voyage: string };
  /** The UTC day the documents are presented, YYYY-MM-DD. */
  presentationDate: string;
};

const same = (a: string, b: string) => tidy(a) === tidy(b);
const tidy = (value: string) =>
  value
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();
const cents = (amount: string) => Number(amount.replace(".", ""));
const money = (currency: string, amount: string) =>
  `${currency} ${Number(amount).toLocaleString("en-GB", { minimumFractionDigits: 2 })}`;
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const DEFECT = /\b(DAMAGED|TORN|WET|STAINED|BROKEN|LEAKING|RUSTY|INSUFFICIENT PACKING)\b/;

function runRules(documents: Documents, context: CheckContext): Rule[] {
  const missing: string[] = [];
  /** The value if it is grounded; otherwise it is noted as missing and the rule cannot decide. */
  const get = (type: DocumentType, name: string): string | undefined => {
    const field = documents[type]?.fields[name];
    if (field?.grounded && field.value !== null) return field.value;
    missing.push(`${type}.${name}`);
    return undefined;
  };
  const rule = (id: string, decide: () => { pass: boolean; detail: string; soft?: boolean }): Rule => {
    missing.length = 0;
    const decided = decide();
    if (missing.length)
      return { id, result: "needs_review", detail: `Not found in the document text: ${missing.join(", ")}` };
    return {
      id,
      result: decided.pass ? "pass" : decided.soft ? "needs_review" : "fail",
      detail: decided.detail,
    };
  };

  return [
    rule("R01", () => {
      const pass =
        same(get("invoice", "seller") ?? "", get("lc_terms", "beneficiary") ?? "") &&
        same(get("invoice", "buyer") ?? "", get("lc_terms", "applicant") ?? "");
      return {
        pass,
        detail: pass
          ? "The invoice is from the beneficiary and made out to the applicant"
          : "The invoice parties differ from the LC's beneficiary and applicant",
      };
    }),
    rule("R02", () => {
      const invoiceCurrency = get("invoice", "currency") ?? "";
      const lcCurrency = get("lc_terms", "currency") ?? "";
      const total = get("invoice", "totalAmount") ?? "0.00";
      const limit = get("lc_terms", "amount") ?? "0.00";
      if (invoiceCurrency !== lcCurrency)
        return { pass: false, detail: `The invoice is in ${invoiceCurrency} and the LC in ${lcCurrency}` };
      const pass = cents(total) <= cents(limit);
      return {
        pass,
        detail: pass
          ? `Invoice ${money(invoiceCurrency, total)} is within the LC amount ${money(lcCurrency, limit)}`
          : `Invoice ${money(invoiceCurrency, total)} exceeds the LC amount ${money(lcCurrency, limit)}`,
      };
    }),
    rule("R03", () => {
      const invoiceGoods = tidy(get("invoice", "goodsDescription") ?? "");
      const words = tidy(get("lc_terms", "goodsDescription") ?? "")
        .split(" ")
        .filter((word) => word.length > 3);
      const absent = words.filter((word) => !invoiceGoods.includes(word));
      return {
        pass: absent.length === 0,
        soft: true,
        detail: absent.length
          ? `Words of the LC's goods description not on the invoice: ${absent.join(", ")}`
          : "The invoice's goods description corresponds with the LC",
      };
    }),
    rule("R04", () => {
      const bill = get("bill_of_lading", "blNumber") ?? "";
      const conflicts: string[] = [];
      if (!same(get("invoice", "blNumber") ?? "", bill)) conflicts.push("the bill number on the invoice");
      if (!same(get("packing_list", "blNumber") ?? "", bill))
        conflicts.push("the bill number on the packing list");
      if (get("packing_list", "packages") !== get("bill_of_lading", "packages")) conflicts.push("packages");
      if (get("packing_list", "grossWeightKg") !== get("bill_of_lading", "grossWeightKg"))
        conflicts.push("gross weight");
      return {
        pass: conflicts.length === 0,
        detail: conflicts.length
          ? `The documents conflict on: ${conflicts.join(", ")}`
          : "Bill number, packages and gross weight agree across the documents",
      };
    }),
    rule("R05", () => {
      const shipped = get("bill_of_lading", "shippedOnBoardDate") ?? "";
      const latest = get("lc_terms", "latestShipmentDate") ?? "";
      const pass = shipped <= latest;
      return {
        pass,
        detail: pass
          ? `Shipped on ${shipped}, on or before the latest shipment date ${latest}`
          : `Shipped on ${shipped}, after the latest shipment date ${latest}`,
      };
    }),
    rule("R06", () => {
      const shipped = get("bill_of_lading", "shippedOnBoardDate") ?? "";
      const expiry = get("lc_terms", "expiryDate") ?? "";
      const period = Number(get("lc_terms", "presentationPeriodDays") ?? "21");
      const days = daysBetween(shipped, context.presentationDate);
      const pass = days <= period && context.presentationDate <= expiry;
      return {
        pass,
        detail: pass
          ? `Presented ${days} days after shipment`
          : days > period
            ? `Presented ${days} days after shipment; the LC allows ${period}`
            : `Presented after the LC expired on ${expiry}`,
      };
    }),
    rule("R07", () => {
      const pass =
        same(get("bill_of_lading", "portOfLoading") ?? "", get("lc_terms", "portOfLoading") ?? "") &&
        same(get("bill_of_lading", "portOfDischarge") ?? "", get("lc_terms", "portOfDischarge") ?? "");
      return {
        pass,
        detail: pass ? "The bill's ports are the LC's" : "The bill's ports differ from the LC's",
      };
    }),
    rule("R08", () => {
      const clauses = Object.entries(documents.bill_of_lading?.fields ?? {})
        .filter(([name]) => name.startsWith("clauses["))
        .map(([, field]) => field.value ?? "");
      // A bill whose text could not be read cannot be called clean.
      get("bill_of_lading", "blNumber");
      const defect = clauses.find((clause) => DEFECT.test(clause.toUpperCase()));
      return {
        pass: !defect,
        detail: defect ? `The bill carries the clause "${defect}"` : "No clause declares defective goods",
      };
    }),
    rule("R09", () => {
      const pass =
        get("invoice", "quantity") === get("packing_list", "quantity") &&
        same(get("invoice", "quantityUnit") ?? "", get("packing_list", "quantityUnit") ?? "");
      return {
        pass,
        detail: pass
          ? "Quantity and unit match between the invoice and the packing list"
          : "Quantity or unit differs between the invoice and the packing list",
      };
    }),
    rule("R10", () => {
      const pass =
        same(get("bill_of_lading", "consignee") ?? "", get("lc_terms", "consignee") ?? "") &&
        same(get("bill_of_lading", "notifyParty") ?? "", get("lc_terms", "notifyParty") ?? "");
      return {
        pass,
        detail: pass
          ? "Consignee and notify party are the LC's"
          : "Consignee or notify party differs from the LC's",
      };
    }),
    rule("R11", () => {
      const pass =
        same(get("bill_of_lading", "vessel") ?? "", context.title.vessel) &&
        same(get("bill_of_lading", "voyage") ?? "", context.title.voyage);
      return {
        pass,
        detail: pass
          ? "Vessel and voyage match the carrier-issued title"
          : "Vessel or voyage differs from the carrier-issued title",
      };
    }),
  ];
}

/* The checker's key: made once per server process, never written anywhere. */

const slot = globalThis as typeof globalThis & {
  clearShadeStandInChecker?: { privateKey: KeyObject; publicKey: string };
};

function checker() {
  if (!slot.clearShadeStandInChecker) {
    const pair = generateKeyPairSync("ed25519");
    // The raw 32-byte public key is the `x` member of the key's JWK form.
    const x = pair.publicKey.export({ format: "jwk" }).x ?? "";
    slot.clearShadeStandInChecker = {
      privateKey: pair.privateKey,
      publicKey: Buffer.from(x, "base64url").toString("hex"),
    };
  }
  return slot.clearShadeStandInChecker;
}

export const STAND_IN_MODEL = "stand-in-line-reader";
export const RULESET_VERSION = "2026.12";

export type SignedCheck = {
  report: Record<string, unknown>;
  reportHash: string;
  signature: string;
  publicKey: string;
  outcome: Result;
};

export function runCheck(
  titleId: string,
  documents: { type: DocumentType; sha256: string; extraction: Extraction }[],
  context: CheckContext,
  createdAt: string,
): SignedCheck {
  const byType: Documents = Object.fromEntries(
    documents.map((document) => [document.type, document.extraction]),
  );
  const rules = runRules(byType, context);
  const unread = documents.some((document) => document.extraction.status !== "extracted");
  const outcome: Result = rules.some((rule) => rule.result === "fail")
    ? "fail"
    : unread || rules.some((rule) => rule.result === "needs_review")
      ? "needs_review"
      : "pass";

  const report = {
    schema: "clearshade.check/v1",
    titleId,
    documents: documents.map(({ type, sha256, extraction }) => ({ type, sha256, fields: extraction.fields })),
    rules,
    // Nothing is screened here, so the report never says "clear" (#42).
    sanctions: { result: "not_screened", listsVersion: null },
    outcome,
    model: STAND_IN_MODEL,
    rulesetVersion: RULESET_VERSION,
    createdAt,
  };
  const hash = blake2b256(utf8(canonicalJson(report)));
  const { privateKey, publicKey } = checker();
  return {
    report,
    reportHash: hex(hash),
    signature: sign(null, hash, privateKey).toString("hex"),
    publicKey,
    outcome,
  };
}
