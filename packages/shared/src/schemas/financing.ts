import { z } from "zod";

import { normaliseCarrierCode } from "../shipment-key.js";
import { BlNumber, Hex32, KeyHash, TitleId } from "./primitives.js";

/** A carrier's registry code as a caller may type it: 2 to 10 letters or digits, in either case. */
const CarrierCodeInput = z
  .string()
  .min(2)
  .max(10)
  .refine((value) => {
    try {
      normaliseCarrierCode(value);
      return true;
    } catch {
      return false;
    }
  }, "expected a carrier code: 2 to 10 letters or digits");

/** Against the title, which the bank may pledge; or against the invoice of a shipment, with no title. */
export const FINANCING_INSTRUMENTS = ["title", "invoice"] as const;
export type FinancingInstrument = (typeof FINANCING_INSTRUMENTS)[number];

/** Finance against a title. Deliberately no amount, tenor or rate: those are agreed with the bank. */
export const TitleFinancingRequestCreate = z.strictObject({
  instrument: z.literal("title"),
  titleId: TitleId,
  bankOrganisationId: z.uuid(),
  checkId: z.uuid(),
  /** The exporter agrees to share the report, the bill number and its salt with this bank only. */
  consent: z.literal(true),
});

/** Finance against an invoice: the bank is told the bill the invoice belongs to, and nothing of a title. */
export const InvoiceFinancingRequestCreate = z.strictObject({
  instrument: z.literal("invoice"),
  bankOrganisationId: z.uuid(),
  /** The uploaded invoice (`POST /v1/titles/{id}/documents`), of the exporter's own. */
  invoiceDocumentId: z.uuid(),
  carrierCode: CarrierCodeInput,
  blNumber: BlNumber,
  /** The exporter agrees to share the bill number with this bank only. */
  consent: z.literal(true),
});

/** What the exporter sends to ask one bank for finance (POST /v1/financing-requests). */
export const FinancingRequestCreate = z.discriminatedUnion("instrument", [
  TitleFinancingRequestCreate,
  InvoiceFinancingRequestCreate,
]);
export type FinancingRequestCreate = z.infer<typeof FinancingRequestCreate>;

/** What the chosen bank node receives. Still no amounts: the loan terms live only in the bank node. */
export const FinancingRequestShared = z.strictObject({
  id: z.uuid(),
  titleId: TitleId,
  checkId: z.uuid(),
  reportHash: Hex32,
  blNumber: BlNumber,
  blSalt: Hex32,
  holderKeyHash: KeyHash,
  createdAt: z.iso.datetime(),
});
export type FinancingRequestShared = z.infer<typeof FinancingRequestShared>;

/** The signed AI report as it travels with a request: the text that was signed, and the signature. */
export const SharedReport = z.strictObject({
  canonical: z.string().min(2).max(2_000_000),
  /** The checker's Ed25519 signature over the report's hash: 64 bytes, lower-case hex. */
  signature: z.string().regex(/^[0-9a-f]{128}$/, "expected 64 bytes of lower-case hex"),
});
export type SharedReport = z.infer<typeof SharedReport>;

/**
 * What the chosen bank receives for an invoice: which bill the invoice belongs to, and which
 * uploaded file it is. No salt, no title and no report: there is none to share.
 */
export const InvoiceFinancingRequestShared = z.strictObject({
  id: z.uuid(),
  instrument: z.literal("invoice"),
  /** The carrier's registry code, upper case. */
  carrierCode: z.string().regex(/^[A-Z0-9]{2,10}$/),
  blNumber: BlNumber,
  invoice: z.strictObject({ documentId: z.uuid(), sha256: Hex32 }),
  createdAt: z.iso.datetime(),
});
export type InvoiceFinancingRequestShared = z.infer<typeof InvoiceFinancingRequestShared>;

/**
 * Why a bank declined, as a code. The platform is never told why in words, and is not told whether
 * the reason was the bank's credit decision: `declined` covers that and anything else.
 *
 *   already_financed     a member bank has financed this shipment (shown to the exporter as such)
 *   verification_failed  the bank's own check of the title, the bill or the report did not pass
 *   declined             the bank does not take the request; no reason is given
 */
export const FINANCING_DECLINE_REASONS = ["already_financed", "verification_failed", "declined"] as const;
export const FinancingDeclineReason = z.enum(FINANCING_DECLINE_REASONS);
export type FinancingDeclineReason = z.infer<typeof FinancingDeclineReason>;

/** POST /v1/financing-requests/{id}/decline, from the addressed bank's node. A code and nothing else. */
export const FinancingRequestDecline = z.strictObject({ reasonCode: FinancingDeclineReason });
export type FinancingRequestDecline = z.infer<typeof FinancingRequestDecline>;

/**
 * GET /v1/bl-lookup, for member banks: the titles issued for a carrier's bill. The title's ID and
 * nothing else of it: not its holder, not its status, not whether it is pledged. More than one
 * match means two titles were issued for one bill, which a bank must see.
 */
export const BlLookupResponse = z.strictObject({
  matches: z.array(z.strictObject({ titleId: TitleId })).min(1),
});
export type BlLookupResponse = z.infer<typeof BlLookupResponse>;
