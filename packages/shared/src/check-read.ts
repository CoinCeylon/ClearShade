/**
 * Reading a check over the API (issue #42): the stored record, who may read it, and the two response
 * bodies. Pure functions: the route handlers of `GET /v1/checks/{id}` and `GET /v1/checker-key` load the
 * rows and call these.
 *
 * A report quotes trade documents. It goes to the exporter who ran the check and to a bank that exporter
 * chose, never to anyone else. A caller who may not read a check gets the same answer as for a check that
 * does not exist.
 */
import { z } from "zod";

import { hex } from "./bytes.js";
import { CheckReport, DocumentType, RuleResult } from "./schemas/check-report.js";
import {
  CheckExtraction,
  DocumentReadStatus,
  HiddenText,
  SuspectedInstructions,
} from "./schemas/extraction.js";
import { Hex32, TitleId } from "./schemas/primitives.js";

/** An Ed25519 signature: 64 bytes as lower-case hex. */
export const Ed25519Signature = z.string().regex(/^[0-9a-f]{128}$/, "expected 64 bytes of lower-case hex");

const recordBase = {
  id: z.uuid(),
  titleId: TitleId,
  /** The exporter organisation that started the check (only the title's holder may start one). */
  requestedByOrganisationId: z.uuid(),
  createdAt: z.iso.datetime(),
};

/** A check that has no signed report (yet). `extraction` is set once the documents are read. */
export const PendingCheck = z.strictObject({
  ...recordBase,
  status: z.enum(["queued", "extracting", "extracted", "needs_review", "failed"]),
  extraction: CheckExtraction.nullable(),
});
export type PendingCheck = z.infer<typeof PendingCheck>;

/**
 * A check with its signed report. Immutable: a re-run is a new check.
 * `reportCanonical` is the exact text that was hashed and signed, kept as text because a JSON column may
 * reorder keys and reformat numbers.
 */
export const CompletedCheck = z.strictObject({
  ...recordBase,
  status: z.literal("completed"),
  extraction: CheckExtraction,
  outcome: RuleResult,
  reportCanonical: z.string().min(1),
  reportHash: Hex32,
  signature: Ed25519Signature,
  /** The public key of the checker key that signed it. */
  publicKey: Hex32,
  rulesetVersion: z.string().min(1),
  model: z.string().min(1),
  completedAt: z.iso.datetime(),
});
export type CompletedCheck = z.infer<typeof CompletedCheck>;

export const CheckRecord = z.discriminatedUnion("status", [PendingCheck, CompletedCheck]);
export type CheckRecord = z.infer<typeof CheckRecord>;

/** A row of `ai_checks`, as far as a check's record goes. The API and the check worker both read it. */
export type StoredCheckRow = {
  id: string;
  titleId: string;
  organisationId: string;
  status: string;
  extraction: unknown;
  outcome: string | null;
  reportCanonical: string | null;
  reportHash: string | null;
  signature: string | null;
  signerPublicKey: string | null;
  rulesetVersion: string | null;
  modelId: string | null;
  createdAt: Date;
  completedAt: Date | null;
};

/**
 * The record of a stored check. Everything that came out of the database is checked again here: a row
 * that is not a check (an unknown status, a report with a part missing, an extraction of another shape)
 * throws, and is never passed on half-read.
 */
export function checkRecordOfRow(row: StoredCheckRow): CheckRecord {
  const base = {
    id: row.id,
    titleId: row.titleId,
    requestedByOrganisationId: row.organisationId,
    createdAt: row.createdAt.toISOString(),
  };
  if (row.status !== "completed")
    return PendingCheck.parse({ ...base, status: row.status, extraction: row.extraction ?? null });
  return CompletedCheck.parse({
    ...base,
    status: "completed",
    extraction: row.extraction,
    outcome: row.outcome,
    reportCanonical: row.reportCanonical,
    reportHash: row.reportHash,
    signature: row.signature,
    publicKey: row.signerPublicKey,
    rulesetVersion: row.rulesetVersion,
    model: row.modelId,
    completedAt: row.completedAt?.toISOString(),
  });
}

/** How each document read, and any text in it that addressed its reader. Not covered by the signature. */
export const UnsignedExtraction = z.strictObject({
  signed: z.literal(false),
  documents: z.array(
    z.strictObject({
      type: DocumentType,
      status: DocumentReadStatus,
      suspectedInstructions: SuspectedInstructions,
      /**
       * Text in the file that cannot be seen on the page (#60). Present when the pages were painted:
       * left out, nobody looked. Its snippets are a document's own hidden text: plain text, never markup.
       */
      hiddenText: HiddenText.optional(),
    }),
  ),
});
export type UnsignedExtraction = z.infer<typeof UnsignedExtraction>;

/** `GET /v1/checks/{id}`. The report fields are present exactly when `status` is `completed`. */
export const CheckResponse = z.strictObject({
  id: z.uuid(),
  titleId: TitleId,
  status: z.enum(["queued", "extracting", "extracted", "needs_review", "failed", "completed"]),
  report: CheckReport.optional(),
  reportHash: Hex32.optional(),
  signature: Ed25519Signature.optional(),
  publicKey: Hex32.optional(),
  rulesetVersion: z.string().optional(),
  model: z.string().optional(),
  createdAt: z.iso.datetime(),
  extraction: UnsignedExtraction.optional(),
});
export type CheckResponse = z.infer<typeof CheckResponse>;

function unsignedExtraction(extraction: CheckExtraction): UnsignedExtraction {
  return {
    signed: false,
    documents: extraction.documents.map((document) => ({
      type: document.type,
      status: document.status,
      suspectedInstructions: document.suspectedInstructions.map(({ quote, page }) => ({ quote, page })),
      ...(document.hiddenText === undefined
        ? {}
        : {
            hiddenText: {
              found: document.hiddenText.found,
              pages: [...document.hiddenText.pages],
              snippets: [...document.hiddenText.snippets],
            },
          }),
    })),
  };
}

/**
 * The response body for a stored check. The report is parsed from the stored canonical text, so a client
 * that canonicalises it again gets the text that was signed. Throws if the stored text is not a report.
 */
export function toCheckResponse(record: CheckRecord): CheckResponse {
  const common = {
    id: record.id,
    titleId: record.titleId,
    status: record.status,
    createdAt: record.createdAt,
  };
  if (record.status !== "completed") {
    return CheckResponse.parse({
      ...common,
      ...(record.extraction ? { extraction: unsignedExtraction(record.extraction) } : {}),
    });
  }
  return CheckResponse.parse({
    ...common,
    report: CheckReport.parse(JSON.parse(record.reportCanonical)),
    reportHash: record.reportHash,
    signature: record.signature,
    publicKey: record.publicKey,
    rulesetVersion: record.rulesetVersion,
    model: record.model,
    extraction: unsignedExtraction(record.extraction),
  });
}

/** Who is asking. Carriers, importers, admins and callers without a session are all `other`. */
export type CheckViewer =
  { kind: "exporter"; organisationId: string } | { kind: "bank"; organisationId: string } | { kind: "other" };

/** A financing request, as far as access to a check goes. */
export type FinancingRequestRef = {
  checkId: string;
  exporterOrganisationId: string;
  bankOrganisationId: string;
};

/**
 * - The exporter organisation that ran the check may read it.
 * - A bank may read it only if a financing request from that exporter to this bank references the check.
 * - Nobody else may.
 */
export function mayReadCheck(
  viewer: CheckViewer,
  check: Pick<CheckRecord, "id" | "requestedByOrganisationId">,
  financingRequests: readonly FinancingRequestRef[],
): boolean {
  switch (viewer.kind) {
    case "exporter":
      return viewer.organisationId === check.requestedByOrganisationId;
    case "bank":
      return financingRequests.some(
        (request) =>
          request.checkId === check.id &&
          request.exporterOrganisationId === check.requestedByOrganisationId &&
          request.bankOrganisationId === viewer.organisationId,
      );
    default:
      return false;
  }
}

/** The body of `GET /v1/checks/{id}` for this caller, or null: the route answers 404, never 403. */
export function checkResponseFor(
  viewer: CheckViewer,
  record: CheckRecord,
  financingRequests: readonly FinancingRequestRef[],
): CheckResponse | null {
  return mayReadCheck(viewer, record, financingRequests) ? toCheckResponse(record) : null;
}

/** `GET /v1/checker-key`: public, for display. A verifier pins the key in its own configuration. */
export const CheckerKeyDocument = z.strictObject({
  algorithm: z.literal("Ed25519"),
  publicKey: Hex32,
});
export type CheckerKeyDocument = z.infer<typeof CheckerKeyDocument>;

/** The public key document for a 32-byte Ed25519 public key (bytes, or lower-case hex). */
export function checkerKeyDocument(publicKey: Uint8Array | string): CheckerKeyDocument {
  return CheckerKeyDocument.parse({
    algorithm: "Ed25519",
    publicKey: typeof publicKey === "string" ? publicKey : hex(publicKey),
  });
}
