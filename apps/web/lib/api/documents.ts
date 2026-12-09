import { z } from "zod";

import { api } from "./client";

/*
 * The four trade documents an exporter uploads for a title (DESIGN §10.1): commercial invoice,
 * packing list, bill of lading and the letter-of-credit terms.
 *
 * TODO(#41): the upload is #41's `POST /v1/titles/{id}/documents`. The list is not in DESIGN §8.2;
 * its shape is the one proposed on issue #45. Confirm both against the OpenAPI when #41 lands.
 */

export const DOCUMENT_TYPES = ["invoice", "packing_list", "bill_of_lading", "lc_terms"] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

/** The API's limit on one document (#41). A larger file is refused before it is sent. */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const TradeDocumentSchema = z.object({
  id: z.string(),
  type: z.enum(DOCUMENT_TYPES),
  fileName: z.string(),
  sizeBytes: z.number().int().min(0),
  sha256,
  uploadedAt: z.iso.datetime(),
});
export type TradeDocument = z.infer<typeof TradeDocumentSchema>;

/** The latest document of each type that has been uploaded for the title. */
export async function listDocuments(titleId: string, signal?: AbortSignal): Promise<TradeDocument[]> {
  return z
    .object({ items: z.array(TradeDocumentSchema) })
    .parse(
      await api<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/documents`, signal ? { signal } : {}),
    ).items;
}

export const UploadedSchema = z.object({ documentId: z.string(), sha256 });
export type Uploaded = z.infer<typeof UploadedSchema>;

/**
 * Uploads one document. The body is multipart: `type` and `document`. A new upload of a type
 * replaces the one before it. The answer carries the SHA-256 of the file the platform stored.
 */
export async function uploadDocument(
  titleId: string,
  type: DocumentType,
  file: File,
  idempotencyKey: string,
): Promise<Uploaded> {
  const body = new FormData();
  body.set("type", type);
  body.set("document", file, file.name);
  return UploadedSchema.parse(
    await api<unknown>(`/v1/titles/${encodeURIComponent(titleId)}/documents`, {
      method: "POST",
      body,
      idempotencyKey,
    }),
  );
}
