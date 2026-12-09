import type { DocumentType } from "@/lib/api/documents";

/* The words of the report page: each rule in plain English, and each field by name. */

/** Ruleset 2026.12 (DESIGN §10.2). A rule ID that is not here is shown by its ID alone. */
export const RULE_TEXT: Record<string, string> = {
  R01: "The invoice is issued by the beneficiary and made out to the applicant",
  R02: "The invoice amount does not exceed the LC amount (a 5% tolerance only if the LC allows it)",
  R03: "The goods description on the invoice corresponds with the LC",
  R04: "The data in all the documents does not conflict",
  R05: "The shipment date is on or before the latest shipment date",
  R06: "The documents are presented within 21 days of shipment and before the LC expires",
  R07: "The bill of lading shows the ports of loading and discharge stated in the LC",
  R08: "The bill of lading is clean: no clause declares defective goods",
  R09: "The quantities match between the invoice and the packing list",
  R10: "The consignee and the notify party are consistent with the LC",
  R11: "The vessel and voyage on the bill of lading match the carrier-issued title",
  R12: "No potential sanctions match on the parties or the vessel",
};

type FieldRef = [document: DocumentType, field: string];

/**
 * The fields each rule reads, so a failed rule can show the quotes it turned on. A name ending in
 * "[" stands for every numbered field of that name, such as the bill's clauses.
 */
export const RULE_FIELDS: Record<string, FieldRef[]> = {
  R01: [
    ["invoice", "seller"],
    ["lc_terms", "beneficiary"],
    ["invoice", "buyer"],
    ["lc_terms", "applicant"],
  ],
  R02: [
    ["invoice", "totalAmount"],
    ["invoice", "currency"],
    ["lc_terms", "amount"],
    ["lc_terms", "currency"],
  ],
  R03: [
    ["invoice", "goodsDescription"],
    ["lc_terms", "goodsDescription"],
  ],
  R04: [
    ["bill_of_lading", "blNumber"],
    ["invoice", "blNumber"],
    ["packing_list", "blNumber"],
    ["bill_of_lading", "packages"],
    ["packing_list", "packages"],
    ["bill_of_lading", "grossWeightKg"],
    ["packing_list", "grossWeightKg"],
  ],
  R05: [
    ["bill_of_lading", "shippedOnBoardDate"],
    ["lc_terms", "latestShipmentDate"],
  ],
  R06: [
    ["bill_of_lading", "shippedOnBoardDate"],
    ["lc_terms", "presentationPeriodDays"],
    ["lc_terms", "expiryDate"],
  ],
  R07: [
    ["bill_of_lading", "portOfLoading"],
    ["lc_terms", "portOfLoading"],
    ["bill_of_lading", "portOfDischarge"],
    ["lc_terms", "portOfDischarge"],
  ],
  R08: [["bill_of_lading", "clauses["]],
  R09: [
    ["invoice", "quantity"],
    ["packing_list", "quantity"],
    ["invoice", "quantityUnit"],
    ["packing_list", "quantityUnit"],
  ],
  R10: [
    ["bill_of_lading", "consignee"],
    ["lc_terms", "consignee"],
    ["bill_of_lading", "notifyParty"],
    ["lc_terms", "notifyParty"],
  ],
  R11: [
    ["bill_of_lading", "vessel"],
    ["bill_of_lading", "voyage"],
  ],
};

const FIELD_LABEL: Record<string, string> = {
  blNumber: "Bill of lading number",
  lcNumber: "LC number",
  grossWeightKg: "Gross weight (kg)",
  netWeightKg: "Net weight (kg)",
  number: "Number",
  shippedOnBoardDate: "Shipped on board",
  presentationPeriodDays: "Presentation period (days)",
};

/** A field's name in words: "totalAmount" is "Total amount", "clauses[0]" is "Clause 1". */
export function fieldLabel(name: string): string {
  const numbered = /^(\w+?)s?\[(\d+)\]$/.exec(name);
  if (numbered) return `${fieldLabel(numbered[1]!)} ${Number(numbered[2]) + 1}`;
  const known = FIELD_LABEL[name];
  if (known) return known;
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
