import { z } from "zod";

import { api, post } from "./client";

/*
 * Asking one member bank for finance (DESIGN §8.2, issue #43).
 *
 * A financing request carries no amount, tenor or rate, here or anywhere on the platform: the
 * loan's terms are agreed with the bank and live only in that bank's node (DESIGN §8.6). Nothing
 * in this file has a field for one.
 *
 * `GET /v1/financing-requests` lists this exporter's requests. An invoice request has no title.
 * `GET /v1/banks?purpose=` is the picker of member banks.
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);

export const BankSchema = z.object({ id: z.string(), name: z.string(), city: z.string().optional() });
export type Bank = z.infer<typeof BankSchema>;

/** A bank as the screens name it: "Bank A (Colombo)". */
export const bankLabel = (bank: Bank) => (bank.city ? `${bank.name} (${bank.city})` : bank.name);

/**
 * `financing`: member banks that lend. `settlement`: banks in the Cardano registry, which can be
 * the buyer's bank in a bank-confirmed sale.
 */
export async function listBanks(purpose: "financing" | "settlement", signal?: AbortSignal): Promise<Bank[]> {
  return z
    .array(BankSchema)
    .parse(await api<unknown>(`/v1/banks?purpose=${purpose}`, signal ? { signal } : {}));
}

/** Against the title, which the bank may pledge; or against the invoice alone. */
export const INSTRUMENTS = ["title", "invoice"] as const;
export type Instrument = (typeof INSTRUMENTS)[number];

export const FinancingRequestSchema = z.object({
  id: z.string(),
  /** Absent when the request is against an invoice and names no title. */
  titleId: hex32.optional(),
  blNumber: z.string(),
  bank: BankSchema,
  instrument: z.enum(INSTRUMENTS).default("title"),
  /** `open`, `pledged` or `declined` today (#43). Any other word is shown as it is. */
  status: z.string(),
  reasonCode: z.string().optional(),
  createdAt: z.iso.datetime(),
});
export type FinancingRequest = z.infer<typeof FinancingRequestSchema>;

export async function listFinancingRequests(signal?: AbortSignal): Promise<FinancingRequest[]> {
  return z
    .object({ items: z.array(FinancingRequestSchema) })
    .parse(await api<unknown>("/v1/financing-requests", signal ? { signal } : {})).items;
}

/** What is sent. `consent` is always true: the form does not send without the box ticked. */
export type FinancingRequestCreate =
  | { instrument: "title"; titleId: string; bankOrganisationId: string; checkId: string; consent: true }
  | {
      instrument: "invoice";
      bankOrganisationId: string;
      invoiceDocumentId: string;
      carrierCode: string;
      blNumber: string;
      consent: true;
    };

export async function createFinancingRequest(
  request: FinancingRequestCreate,
  idempotencyKey: string,
): Promise<{ id: string }> {
  return z
    .object({ id: z.string() })
    .parse(await post<unknown>("/v1/financing-requests", request, { idempotencyKey }));
}
