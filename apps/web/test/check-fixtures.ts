import { createHash } from "node:crypto";

import { extract, runCheck, type DocumentType } from "@/app/mock-api/check-engine";
import { sampleDocument, type SampleName, type SampleTitle } from "@/app/mock-api/sample-documents";

import { EXPORTER, TITLE_ID } from "./title-fixtures";

/*
 * Signed check answers for the exporter's tests, made the way the stand-in API makes them: from
 * the fictional sample PDFs, through the stand-in's line reader and rules, signed with a key that
 * exists only for this test run. Everything here is fictional.
 */

/** The bill in `titleDetail()`, as the sample documents print it. */
export const SAMPLE_TITLE: SampleTitle = {
  blNumber: "SOLU2612040017",
  vessel: "Serendib Pearl",
  voyage: "048W",
  portOfLoading: "Colombo",
  portOfDischarge: "Hamburg",
  shipper: EXPORTER.name,
  consignee: "Hanse Tea Import GmbH",
  shippedOnBoardDate: "2026-12-03",
};

export const CHECK_ID = "5e7e0d1b-00c1-4000-8000-000000000001";
export const CREATED_AT = "2026-12-05T08:00:00.000Z";

const CONSISTENT: Record<DocumentType, SampleName> = {
  invoice: "invoice",
  packing_list: "packing-list",
  bill_of_lading: "bill-of-lading",
  lc_terms: "lc-terms",
};

type Field = { value: string | null; quote: string | null; page: number | null; grounded: boolean };
/** The signed report as the tests read and change it (DESIGN §10.4). */
export type Report = {
  documents: { type: DocumentType; sha256: string; fields: Record<string, Field> }[];
  rules: { id: string; result: "pass" | "fail" | "needs_review"; detail: string }[];
  outcome: "pass" | "fail" | "needs_review";
  model: string;
  rulesetVersion: string;
};

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A sample PDF as a file the user could choose. */
export function sampleFile(name: SampleName): File {
  return new File([new Uint8Array(sampleDocument(name, SAMPLE_TITLE))], `${name}.pdf`, {
    type: "application/pdf",
  });
}

/** `GET /v1/checks/{id}` for a finished check of the four documents, with any of them swapped. */
export function signedCheck(swap: Partial<Record<DocumentType, SampleName>> = {}) {
  const documents = (Object.keys(CONSISTENT) as DocumentType[]).map((type) => {
    const bytes = sampleDocument(swap[type] ?? CONSISTENT[type], SAMPLE_TITLE);
    return { type, sha256: sha256Hex(bytes), extraction: extract(type, bytes) };
  });
  const signed = runCheck(
    TITLE_ID,
    documents,
    { title: { vessel: SAMPLE_TITLE.vessel, voyage: SAMPLE_TITLE.voyage }, presentationDate: "2026-12-05" },
    CREATED_AT,
  );
  return {
    id: CHECK_ID,
    titleId: TITLE_ID,
    blNumber: SAMPLE_TITLE.blNumber,
    status: "completed",
    outcome: signed.outcome,
    createdAt: CREATED_AT,
    report: signed.report as unknown as Report,
    reportHash: signed.reportHash,
    signature: signed.signature,
    publicKey: signed.publicKey,
    rulesetVersion: "2026.12",
    model: "stand-in-line-reader",
    extraction: {
      documents: documents.map(({ extraction }) => ({
        type: extraction.type,
        status: extraction.status,
        suspectedInstructions: extraction.suspectedInstructions,
      })),
    },
  };
}

export type SignedCheckAnswer = ReturnType<typeof signedCheck>;

/** The row of a check in a list. */
export const checkSummary = (overrides: Record<string, unknown> = {}) => ({
  id: CHECK_ID,
  titleId: TITLE_ID,
  blNumber: SAMPLE_TITLE.blNumber,
  status: "completed",
  outcome: "pass",
  createdAt: CREATED_AT,
  ...overrides,
});

/** One stored document, as `GET /v1/titles/{id}/documents` lists it. */
export function storedDocument(type: DocumentType, overrides: Record<string, unknown> = {}) {
  const bytes = sampleDocument(CONSISTENT[type], SAMPLE_TITLE);
  return {
    id: `5e7e0d1b-00d${Object.keys(CONSISTENT).indexOf(type) + 1}-4000-8000-000000000001`,
    type,
    fileName: `${CONSISTENT[type]}.pdf`,
    sizeBytes: bytes.length,
    sha256: sha256Hex(bytes),
    uploadedAt: "2026-12-05T07:30:00.000Z",
    ...overrides,
  };
}

export const ALL_DOCUMENTS = (Object.keys(CONSISTENT) as DocumentType[]).map((type) => storedDocument(type));

export const BANK_A = { id: "5e7e0d1b-00a1-4000-8000-00000000000a", name: "Bank A", city: "Colombo" };
export const BANK_B = { id: "5e7e0d1b-00a2-4000-8000-00000000000b", name: "Bank B", city: "Colombo" };
export const BANK_C = { id: "5e7e0d1b-00a3-4000-8000-00000000000c", name: "Bank C", city: "Hamburg" };
