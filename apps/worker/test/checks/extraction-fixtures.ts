/*
 * The fixture PDFs of #41 and the hand-written stand-in answers that go with them, for the tests of the
 * extraction. No model is called anywhere: `FakeModel` answers from the hand-written files.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  docCommitmentFromPdf,
  fromHex,
  hex,
  sha256,
  type DocumentType,
  type PendingCheck,
} from "@clearshade/shared";

import type { AiCheckDeps, AiCheckLogEntry } from "../../src/checks/ai-check.job.js";
import type { ModelAnswer, ModelClient, ModelRequest } from "../../src/checks/extract.js";
import { InMemoryExtractionCache } from "../../src/checks/extraction-cache.js";
import type { TitleFacts } from "../../src/checks/rules/index.js";
import { InMemoryCheckStore, type CheckDocumentRef } from "../../src/checks/store.js";
import { DOC_SALT, NOW, SANCTIONS, TEST_KEY, TITLE_ID } from "./fixtures.js";

export const PDF_FOLDER = fileURLToPath(new URL("../../fixtures/pdf/", import.meta.url));
export const ANSWER_FOLDER = fileURLToPath(new URL("../../fixtures/hand-written-answers/", import.meta.url));

export const MODEL = "claude-opus-5-5";

/** The bytes of a committed fixture PDF. */
export function pdf(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${PDF_FOLDER}${name}`));
}

export type HandWrittenAnswer = {
  handWritten: true;
  note: string;
  docType: DocumentType;
  pdf: string;
  output: Record<string, unknown>;
};

/** A hand-written stand-in answer, by file name without `.json`. A fresh copy on every call. */
export function answer(name: string): HandWrittenAnswer {
  return JSON.parse(readFileSync(`${ANSWER_FOLDER}${name}.json`, "utf8")) as HandWrittenAnswer;
}

export const answerNames = (): string[] =>
  readdirSync(ANSWER_FOLDER)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();

/** The four documents of the consistent set: document type, PDF file, answer file. */
export const CONSISTENT: readonly (readonly [DocumentType, string, string])[] = [
  ["invoice", "invoice.pdf", "invoice"],
  ["packing_list", "packing-list.pdf", "packing-list"],
  ["bill_of_lading", "bill-of-lading.pdf", "bill-of-lading"],
  ["lc_terms", "lc-terms.pdf", "lc-terms"],
];

/** The title a carrier issued with this file as its bill of lading: R11 compares the upload with it. */
export const titleFor = (billOfLading: string): TitleFacts => ({
  vessel: "Demo Voyager",
  voyage: "048W",
  docSalt: DOC_SALT,
  docCommitment: hex(docCommitmentFromPdf(fromHex(DOC_SALT), pdf(billOfLading))),
});
export const FIXTURE_TITLE: TitleFacts = titleFor("bill-of-lading.pdf");

const hashOf = (bytes: Uint8Array) => hex(sha256(bytes));

/**
 * A model client that answers from a table, by the hash of the PDF it is given. It counts its calls and
 * the most calls that were ever running at once. An entry may be an answer, or a function that throws.
 */
export class FakeModel implements ModelClient {
  readonly calls: { docType: DocumentType; sha256: string }[] = [];
  maxRunning = 0;
  #running = 0;
  readonly #answers = new Map<string, ModelAnswer | (() => ModelAnswer)>();

  /** Answers this PDF with a hand-written answer file. */
  give(pdfName: string, answerName: string, model = MODEL): this {
    return this.set(pdfName, { kind: "parsed", model, output: answer(answerName).output });
  }

  /** Answers a file that is not one of the fixtures, given as its bytes. */
  setBytes(bytes: Uint8Array, reply: ModelAnswer | (() => ModelAnswer)): this {
    this.#answers.set(hashOf(bytes), reply);
    return this;
  }

  set(pdfName: string, reply: ModelAnswer | (() => ModelAnswer)): this {
    this.#answers.set(hashOf(pdf(pdfName)), reply);
    return this;
  }

  async extract(request: ModelRequest): Promise<ModelAnswer> {
    const hash = hashOf(request.pdf);
    this.calls.push({ docType: request.docType, sha256: hash });
    this.#running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.#running);
    try {
      // Give the other documents a chance to start, so that the limit on parallel calls shows.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const reply = this.#answers.get(hash);
      if (reply === undefined) throw new Error("the fake model has no answer for this file");
      return typeof reply === "function" ? reply() : structuredClone(reply);
    } finally {
      this.#running -= 1;
    }
  }
}

export const CHECK_ID = "0b0e7c5e-6f0e-4c7e-9d59-6f8a3d5b1a01";
export const ORG_ID = "5a1f2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b";

const documentId = (index: number) => `d0c00000-0000-4000-8000-00000000000${index}`;

/** A check on the given PDFs, queued, with everything the job needs, all in memory. */
export function setUp(files: readonly (readonly [DocumentType, string])[], model: ModelClient) {
  const stored = new Map<string, Uint8Array>();
  const refs: CheckDocumentRef[] = files.map(([type, name], index) => {
    const bytes = pdf(name);
    stored.set(documentId(index), bytes);
    return { documentId: documentId(index), type, sha256: hashOf(bytes) };
  });
  const store = new InMemoryCheckStore();
  const check: PendingCheck = {
    id: CHECK_ID,
    titleId: TITLE_ID,
    requestedByOrganisationId: ORG_ID,
    createdAt: "2026-12-12T07:59:00.000Z",
    status: "queued",
    extraction: null,
  };
  store.put(check, refs);
  const log: AiCheckLogEntry[] = [];
  const cache = new InMemoryExtractionCache();
  const reads: string[] = [];
  const deps: AiCheckDeps = {
    store,
    key: TEST_KEY,
    now: () => NOW,
    sanctions: SANCTIONS,
    documents: {
      read: (id) => {
        reads.push(id);
        const bytes = stored.get(id);
        return bytes === undefined ? Promise.reject(new Error("no such document")) : Promise.resolve(bytes);
      },
    },
    model,
    modelId: MODEL,
    cache,
    titleFacts: () => Promise.resolve(FIXTURE_TITLE),
    log: (entry) => log.push(entry),
  };
  return { deps, store, cache, log, refs, stored, reads };
}

/** A fake model that has the hand-written answer for each document of the consistent set. */
export function consistentModel(): FakeModel {
  const model = new FakeModel();
  for (const [, file, name] of CONSISTENT) model.give(file, name);
  return model;
}

export const consistentFiles = (): (readonly [DocumentType, string])[] =>
  CONSISTENT.map(([type, file]) => [type, file] as const);
