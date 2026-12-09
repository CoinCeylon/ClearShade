import type { TitleIssueRequest } from "@clearshade/shared";
import { z } from "zod";

import { api, post } from "./client";

/*
 * Titles as the platform API reports them to a signed-in party.
 *
 * TODO(#32): these shapes are the ones proposed on issue #34 while the API's title endpoints are
 * being built. Confirm them against the OpenAPI when #32 lands, then move the schemas to
 * `@clearshade/shared`.
 *
 * The API also returns the bill-number salt to the carrier and the holder. No schema here names
 * it, so zod drops it on parsing and it never reaches this app's state, a URL or a QR code
 * (DESIGN §5.4: with that salt anyone could test bill numbers against the on-chain commitment).
 */

const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
/** A key hash as Cardano writes it: 28 bytes in hexadecimal. */
export const KEY_HASH = /^[0-9a-f]{56}$/;

export const TITLE_STATUSES = [
  "issuing",
  "active",
  "pledged",
  "listed",
  "surrender_requested",
  "retired",
] as const;
export type TitleStatus = (typeof TITLE_STATUSES)[number];

/** What the status filter can ask for: every state a confirmed title can be in. */
export const TITLE_FILTERS = ["active", "pledged", "listed", "surrender_requested", "retired"] as const;
export type TitleFilter = (typeof TITLE_FILTERS)[number];

export function isTitleFilter(value: unknown): value is TitleFilter {
  return typeof value === "string" && (TITLE_FILTERS as readonly string[]).includes(value);
}

const Party = z.object({ name: z.string(), address: z.string().optional() });

export const TitleSummarySchema = z.object({
  id: hex32,
  status: z.enum(TITLE_STATUSES),
  /** A listed title can also be pledged, so the pledge is reported on its own. */
  pledged: z.boolean(),
  listed: z.boolean(),
  blNumber: z.string(),
  vessel: z.object({ name: z.string() }),
  voyage: z.string(),
  holder: z.object({
    organisationId: z.string(),
    name: z.string(),
    /** The key that holds the title on Cardano. Public there; the name beside it is not. */
    keyHash: z.string().regex(KEY_HASH).optional(),
  }),
  issuedAt: z.iso.datetime(),
  issueTxHash: hex32.nullable(),
  surrenderRequest: z
    .object({
      id: z.string(),
      requestedAt: z.iso.datetime(),
      /** The carrier has approved, and the holder's own wallet has yet to sign (#47). */
      approvedAt: z.iso.datetime().optional(),
    })
    .optional(),
});
export type TitleSummary = z.infer<typeof TitleSummarySchema>;

export const TitlePageSchema = z.object({
  items: z.array(TitleSummarySchema),
  nextCursor: z.string().nullable(),
});
export type TitlePage = z.infer<typeof TitlePageSchema>;

export const TITLE_EVENT_KINDS = [
  "issued",
  "transferred",
  "pledged",
  "pledge_released",
  "enforced",
  "listed",
  "listing_cancelled",
  "sold",
  "surrender_requested",
  "surrendered",
] as const;
export type TitleEventKind = (typeof TITLE_EVENT_KINDS)[number];

export const TitleDetailSchema = TitleSummarySchema.extend({
  bl: z.object({
    portOfLoading: z.string(),
    portOfDischarge: z.string(),
    shipper: Party,
    consignee: Party,
    notifyParty: Party.optional(),
    containers: z.array(z.string()),
    shippedOnBoardDate: z.string(),
  }),
  carrierCode: z.string(),
  /** Given only to the issuing carrier and the trade parties. It travels with the bill. */
  docSalt: hex32.optional(),
  documentSha256: hex32.optional(),
  history: z.array(
    z.object({
      kind: z.enum(TITLE_EVENT_KINDS),
      at: z.iso.datetime(),
      /** Absent for a step that is not a transaction, such as a surrender request. */
      txHash: hex32.optional(),
    }),
  ),
  /** When the platform last read this title from the chain. */
  indexedAt: z.iso.datetime(),
  /** A transaction for this title that has not reached a final state yet. */
  pendingTransactionId: z.string().optional(),
});
export type TitleDetail = z.infer<typeof TitleDetailSchema>;

export const IssueResultSchema = z.object({
  titleId: hex32,
  transactionId: z.string(),
  txHash: hex32,
});
export type IssueResult = z.infer<typeof IssueResultSchema>;

export const TransactionStartedSchema = z.object({ transactionId: z.string(), txHash: hex32.optional() });
export type TransactionStarted = z.infer<typeof TransactionStartedSchema>;

export const OrganisationSchema = z.object({ id: z.string(), name: z.string() });
export type Organisation = z.infer<typeof OrganisationSchema>;

export async function listTitles(
  query: { status?: TitleFilter | undefined; cursor?: string | undefined },
  signal?: AbortSignal,
): Promise<TitlePage> {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.cursor) params.set("cursor", query.cursor);
  const suffix = params.size ? `?${params.toString()}` : "";
  return TitlePageSchema.parse(await api<unknown>(`/v1/titles${suffix}`, signal ? { signal } : {}));
}

export async function getTitle(id: string, signal?: AbortSignal): Promise<TitleDetail> {
  return TitleDetailSchema.parse(
    await api<unknown>(`/v1/titles/${encodeURIComponent(id)}`, signal ? { signal } : {}),
  );
}

/** The API's limit on the bill of lading PDF (#32). The form refuses a larger file before sending it. */
export const MAX_BL_PDF_BYTES = 10 * 1024 * 1024;

/**
 * Issues a title. The body is multipart: `data` is the bill's details as JSON and `document` is the
 * PDF. The browser writes the multipart boundary, so no content type is set here.
 */
export async function issueTitle(
  request: TitleIssueRequest,
  document: File,
  idempotencyKey: string,
): Promise<IssueResult> {
  const body = new FormData();
  body.set("data", JSON.stringify(request));
  body.set("document", document, document.name);
  return IssueResultSchema.parse(await api<unknown>("/v1/titles", { method: "POST", body, idempotencyKey }));
}

/** The carrier's half of a surrender: approving it burns the title token. */
export async function approveSurrender(
  titleId: string,
  requestId: string,
  idempotencyKey: string,
): Promise<TransactionStarted> {
  return TransactionStartedSchema.parse(
    await post<unknown>(
      `/v1/titles/${encodeURIComponent(titleId)}/surrender`,
      { approve: true, requestId },
      { idempotencyKey },
    ),
  );
}

/** Who a title is transferred to: an organisation on the platform, or a key hash pasted by hand. */
export type TransferRecipient = { organisationId: string } | { keyHash: string };

/**
 * Endorses a title to a new holder. For an organisation, the API finds its holder key: the browser
 * is never told which key belongs to which company (DESIGN §5.5).
 */
export async function transferTitle(
  titleId: string,
  recipient: TransferRecipient,
  idempotencyKey: string,
): Promise<TransactionStarted> {
  const body =
    "keyHash" in recipient
      ? { newHolder: recipient.keyHash }
      : { newHolderOrganisationId: recipient.organisationId };
  return TransactionStartedSchema.parse(
    await post<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/transfer`, body, { idempotencyKey }),
  );
}

/**
 * Organisations for a picker. With a role: the carrier picks the exporter that will hold a new
 * title. Without one: every organisation that can hold a title, for a transfer.
 */
export async function listOrganisations(
  role: "exporter" | "importer" | undefined,
  signal?: AbortSignal,
): Promise<Organisation[]> {
  const suffix = role ? `?role=${role}` : "";
  return z
    .array(OrganisationSchema)
    .parse(await api<unknown>(`/v1/organisations${suffix}`, signal ? { signal } : {}));
}
