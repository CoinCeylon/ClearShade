/**
 * The cache of model answers (issue #41, step 9). An answer is kept under the file's hash, the document
 * type, the prompt version and the model that was asked, so a check that is run again after one file
 * was replaced sends only that file to the model.
 *
 * What is cached is the model's answer before grounding. It quotes the document, so the real table is
 * protected like the documents themselves, and nothing of it is logged.
 */
import type { DocumentType } from "@clearshade/shared";

export type ExtractionCacheKey = {
  /** SHA-256 of the file, lower-case hex. */
  sha256: string;
  docType: DocumentType;
  promptVersion: string;
  /** The model that was asked. */
  model: string;
};

/** A model's answer: the model that gave it, and what it returned. Checked again whenever it is read. */
export type CachedAnswer = { model: string; output: unknown };

export interface ExtractionCache {
  get(key: ExtractionCacheKey): Promise<CachedAnswer | undefined>;
  set(key: ExtractionCacheKey, answer: CachedAnswer): Promise<void>;
}

/** The key as one string. No part can contain the separator: a hash, an enum, a version, a model name. */
export function cacheKeyText(key: ExtractionCacheKey): string {
  return JSON.stringify([key.sha256, key.docType, key.promptVersion, key.model]);
}

/** For tests. Keeps its own copies. */
export class InMemoryExtractionCache implements ExtractionCache {
  readonly #answers = new Map<string, CachedAnswer>();

  get(key: ExtractionCacheKey): Promise<CachedAnswer | undefined> {
    const answer = this.#answers.get(cacheKeyText(key));
    return Promise.resolve(answer === undefined ? undefined : structuredClone(answer));
  }

  set(key: ExtractionCacheKey, answer: CachedAnswer): Promise<void> {
    this.#answers.set(cacheKeyText(key), structuredClone(answer));
    return Promise.resolve();
  }

  get size(): number {
    return this.#answers.size;
  }
}
