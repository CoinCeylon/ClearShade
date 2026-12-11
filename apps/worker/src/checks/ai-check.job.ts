/**
 * The `ai-check` job (issue #41, step 9; DESIGN §8.5 and §10.1): read and ground every document of a
 * check, store the extraction, then apply the rules and sign the report (#42's `completeCheck`).
 *
 * A plain function over interfaces: the queue, the database, the document store and the model are all
 * passed in. The worker's start-up wires the real ones; tests pass fakes.
 *
 * Statuses: `queued` → `extracting` → `extracted` or `needs_review` → `completed`; or `failed`.
 *
 * Errors:
 *  - a transient model error (rate limit, server error, overload, lost connection), and any error
 *    nobody expected, make the job throw `AiCheckRetry`, so that the queue runs it again. On the queue's
 *    last attempt the check is also marked `failed`;
 *  - any other model error, a stored file whose hash is not the recorded one, and a check with no
 *    usable list of documents mark the check `failed` with a short error type, and nothing is thrown:
 *    running it again would give the same answer.
 *
 * Nothing a document says, no file content and no key is logged or put into an error: log entries are
 * built from IDs, enums and counts only.
 */
import {
  CheckExtraction,
  hex,
  sha256,
  type DocumentReadStatus,
  type DocumentType,
  type GroundedDocument,
  type RuleResult,
} from "@clearshade/shared";

import { completeCheck, type CompleteCheckDeps } from "./complete-check.js";
import {
  acceptsModel,
  extractDocument,
  ModelCallError,
  type ExtractOptions,
  type ModelClient,
} from "./extract.js";
import type { ExtractionCache, ExtractionCacheKey } from "./extraction-cache.js";
import { groundDocument, unreadDocument, type Painted } from "./ground.js";
import { checkedPage, visibilityVersion, type PageCacheKey, type PageVisibilityCache } from "./page-cache.js";
import { pagesToPaint, summarisePainted, type PaintedPage } from "./painted-pages.js";
import { PROMPT_VERSION } from "./prompt.js";
import type { TitleFacts } from "./rules/index.js";
import { parseModelExtraction, type ModelExtraction } from "./schemas.js";
import { CheckNotFound, type AiCheckStore, type CheckDocumentRef } from "./store.js";
import { readTextLayer, UnreadablePdf, type TextLayer } from "./text-layer.js";
import {
  DEFAULT_VISIBILITY,
  readPageVisibility,
  VisibilityError,
  type PageVisibility,
} from "./visibility.js";

/** At most this many documents are read at the same time. */
export const MAX_PARALLEL_DOCUMENTS = 2;
/** The upload limit of the API, checked again before a file is parsed or sent anywhere. */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // %PDF-

/** The decrypted bytes of a stored document (the `DocumentStore` of #32). */
export interface DocumentSource {
  read(documentId: string): Promise<Uint8Array>;
}

/** Why a document was left for a person. */
export type DocumentNote =
  | "refusal"
  | "unparseable"
  | "unexpected_model"
  | "not_a_pdf"
  | "too_large"
  | "unreadable_pdf"
  | "scanned"
  /** A page a quote is said to be on could not be painted, or is beyond the limit on painted pages. */
  | "pages_not_painted";

/** One log entry. IDs, enums and counts: there is no field a document's text could go into. */
export type AiCheckLogEntry =
  | { event: "ai-check.started"; checkId: string; documents: number }
  | {
      event: "ai-check.document";
      checkId: string;
      docType: DocumentType;
      status: DocumentReadStatus;
      cached: boolean;
      note?: DocumentNote;
      grounded: number;
      ungrounded: number;
      suspectedInstructions: number;
      /** How many pages were painted to see which text is visible, and whether hidden text was found. */
      paintedPages: number;
      hiddenText: boolean;
    }
  | { event: "ai-check.extracted"; checkId: string; status: "extracted" | "needs_review" }
  | { event: "ai-check.failed"; checkId: string; errorType: string; willRetry: boolean }
  | { event: "ai-check.completed"; checkId: string; outcome: RuleResult };

export type AiCheckDeps = Omit<CompleteCheckDeps, "store"> & {
  store: AiCheckStore;
  documents: DocumentSource;
  model: ModelClient;
  /** The model that is asked: part of the cache key, and the name the report gives. */
  modelId: string;
  /** True when server-side fallbacks are on (`AI_SERVER_SIDE_FALLBACK=true`). */
  allowOtherModels?: boolean;
  cache: ExtractionCache;
  /** Paints one page of a PDF and says which of its text can be seen. `readPageVisibility` unless a test replaces it. */
  paintPage?: (pdf: Uint8Array, page: number) => Promise<PageVisibility>;
  /** Painted pages by file hash and page, if they are kept. Without it every page is painted each time. */
  pageCache?: PageVisibilityCache;
  /** At most this many pages of one document are painted. */
  maxPaintedPages?: number;
  /** The carrier's issue data of the title, for rule R11. */
  titleFacts(titleId: string): Promise<TitleFacts>;
  log?: (entry: AiCheckLogEntry) => void;
};

export type AiCheckJob = {
  checkId: string;
  /** True on the queue's last attempt: a transient error then also marks the check `failed`. */
  lastAttempt?: boolean;
};

export type AiCheckResult =
  { status: "completed"; outcome: RuleResult } | { status: "failed"; errorType: string };

/**
 * What the job throws for the queue to run it again. It carries a short error type and nothing else:
 * a queue keeps the message of a failed job, and the error underneath may quote a file or a request.
 */
export class AiCheckRetry extends Error {
  override readonly name = "AiCheckRetry";
  constructor(
    readonly checkId: string,
    readonly errorType: string,
  ) {
    super(`ai-check ${checkId}: ${errorType}`);
  }
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,40}$/;
/** The type of an error nobody expected: its class name if that is a plain word, never its message. */
function unexpectedType(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return ERROR_NAME.test(name) ? `unexpected-error-${name}` : "unexpected-error";
}

/** The check cannot be done, and running the job again would not help. */
class PermanentFailure extends Error {
  override readonly name = "PermanentFailure";
  constructor(readonly errorType: string) {
    super(`the check cannot be done: ${errorType}`);
  }
}

/**
 * Runs `work` on every item, at most `limit` at a time. Once one fails, no further item is started;
 * those already running are waited for. Returns the results in order, or throws the first error by the
 * order of the items.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const errors: { index: number; error: unknown }[] = [];
  let next = 0;
  const runner = async () => {
    while (errors.length === 0 && next < items.length) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        errors.push({ index, error });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, runner));
  const first = errors.sort((a, b) => a.index - b.index)[0];
  if (first !== undefined) throw first.error;
  return results;
}

const isPdf = (bytes: Uint8Array) => PDF_MAGIC.every((byte, index) => bytes[index] === byte);

type Read = {
  document: GroundedDocument;
  model?: string;
  cached: boolean;
  note?: DocumentNote;
  paintedPages: number;
};

/**
 * Paints the pages of a document that hold quotes, and as many of the others as the limit allows, and
 * says what was found (issue #60). A page that cannot be painted, or takes too long, ends the painting:
 * the document is then incomplete and goes to a person. Any other error is not caught here.
 */
async function paintDocument(
  deps: AiCheckDeps,
  ref: CheckDocumentRef,
  bytes: Uint8Array,
  extraction: ModelExtraction,
  pageCount: number,
): Promise<Painted & { pages: number }> {
  const paint = deps.paintPage ?? readPageVisibility;
  const chosen = pagesToPaint(
    ref.type,
    extraction,
    pageCount,
    deps.maxPaintedPages ?? DEFAULT_VISIBILITY.maxPages,
  );
  // Pages are painted with the default thresholds, so a cached page must have been painted under those.
  const version = visibilityVersion(DEFAULT_VISIBILITY);
  const painted: PaintedPage[] = [];
  let incomplete = chosen.leftOut.length > 0;
  for (const page of chosen.pages) {
    // Every page is checked before it is used, cached or freshly painted: its runs and its visible
    // text must agree. The cache is storage, not a source of truth.
    const key: PageCacheKey = { sha256: ref.sha256, page, version };
    let found = checkedPage(await deps.pageCache?.get(key));
    if (found === undefined) {
      try {
        found = checkedPage(await paint(bytes, page));
      } catch (error) {
        if (!(error instanceof VisibilityError)) throw error;
      }
      // Not painted, or painted into something that does not agree with itself: the document is for a person.
      if (found === undefined) {
        incomplete = true;
        break;
      }
      await deps.pageCache?.set(key, found);
    }
    painted.push({ page, painted: found });
  }
  const { visible, hiddenText } = summarisePainted(painted);
  // Hidden text that was found is always reported. "None found" is said only of a document every page
  // of which was painted: not when painting stopped early, and not of a document longer than the limit.
  const looked = painted.length === pageCount || hiddenText.found;
  return { visible, ...(looked ? { hiddenText } : {}), incomplete, pages: painted.length };
}

async function readDocument(deps: AiCheckDeps, ref: CheckDocumentRef): Promise<Read> {
  const bytes = await deps.documents.read(ref.documentId);
  // The hash the platform recorded at upload is the one the report will carry. A stored file that
  // does not have it is not the file that was uploaded.
  if (hex(sha256(bytes)) !== ref.sha256) throw new PermanentFailure("document-hash-mismatch");
  const unread = (note: DocumentNote): Read => ({
    document: unreadDocument(ref.type, ref.sha256),
    cached: false,
    note,
    paintedPages: 0,
  });
  if (bytes.length > MAX_PDF_BYTES) return unread("too_large");
  if (!isPdf(bytes)) return unread("not_a_pdf");

  let layer: TextLayer;
  try {
    layer = await readTextLayer(bytes);
  } catch (error) {
    if (error instanceof UnreadablePdf) return unread("unreadable_pdf");
    throw error;
  }

  const options: ExtractOptions = { model: deps.modelId, allowOtherModels: deps.allowOtherModels ?? false };
  const key: ExtractionCacheKey = {
    sha256: ref.sha256,
    docType: ref.type,
    promptVersion: PROMPT_VERSION,
    model: deps.modelId,
  };
  let answer: { model: string; extraction: ModelExtraction } | undefined;
  // A cached answer is checked like a fresh one: the cache is storage, not a source of truth.
  const cached = await deps.cache.get(key);
  if (cached !== undefined && typeof cached.model === "string" && acceptsModel(options, cached.model)) {
    const extraction = parseModelExtraction(ref.type, cached.output);
    if (extraction !== undefined) answer = { model: cached.model, extraction };
  }
  const fromCache = answer !== undefined;
  if (answer === undefined) {
    const extracted = await extractDocument(deps.model, { pdf: bytes, docType: ref.type }, options);
    if (extracted.status !== "extracted") return unread(extracted.reason);
    answer = { model: extracted.model, extraction: extracted.extraction };
    await deps.cache.set(key, { model: answer.model, output: answer.extraction });
  }

  // A scan has no text to hide or to show. Any other document is painted, to see which text is visible.
  const painted = layer.scanned
    ? undefined
    : await paintDocument(deps, ref, bytes, answer.extraction, layer.pages.length);
  const document = groundDocument(ref.type, ref.sha256, answer.extraction, layer, painted);
  const note: DocumentNote | undefined = layer.scanned
    ? "scanned"
    : painted?.incomplete === true
      ? "pages_not_painted"
      : undefined;
  return {
    document,
    model: answer.model,
    cached: fromCache,
    ...(note === undefined ? {} : { note }),
    paintedPages: painted?.pages ?? 0,
  };
}

function countFields(document: GroundedDocument): { grounded: number; ungrounded: number } {
  let grounded = 0;
  let ungrounded = 0;
  for (const field of Object.values(document.fields ?? {}).flat()) {
    if (field.grounded) grounded += 1;
    else if (field.value !== null || field.quote !== null) ungrounded += 1;
  }
  return { grounded, ungrounded };
}

/** The model name of the check: the models that answered, the one that was asked first. */
function modelsOf(asked: string, answered: readonly string[]): string {
  const others = [...new Set(answered)].filter((model) => model !== asked).sort();
  const named = answered.includes(asked) || others.length === 0 ? [asked, ...others] : others;
  return named.join(", ").slice(0, 100);
}

async function extract(deps: AiCheckDeps, checkId: string): Promise<void> {
  const refs = await deps.store.documentsOf(checkId);
  const types = new Set(refs.map((ref) => ref.type));
  if (refs.length === 0 || refs.length > 4 || types.size !== refs.length)
    throw new PermanentFailure("documents-invalid");

  await deps.store.markExtracting(checkId);
  deps.log?.({ event: "ai-check.started", checkId, documents: refs.length });

  const reads = await mapLimit(refs, MAX_PARALLEL_DOCUMENTS, async (ref) => {
    const read = await readDocument(deps, ref);
    deps.log?.({
      event: "ai-check.document",
      checkId,
      docType: ref.type,
      status: read.document.status,
      cached: read.cached,
      ...(read.note === undefined ? {} : { note: read.note }),
      ...countFields(read.document),
      suspectedInstructions: read.document.suspectedInstructions.length,
      paintedPages: read.paintedPages,
      hiddenText: read.document.hiddenText?.found === true,
    });
    return read;
  });

  const extraction = CheckExtraction.parse({
    model: modelsOf(
      deps.modelId,
      reads.flatMap((read) => (read.model === undefined ? [] : [read.model])),
    ),
    documents: reads.map((read) => read.document),
  });
  const status = reads.every((read) => read.document.status === "extracted") ? "extracted" : "needs_review";
  await deps.store.saveExtraction(checkId, extraction, status);
  deps.log?.({ event: "ai-check.extracted", checkId, status });
}

/**
 * Runs one check to its signed report. Safe to run again: a completed check is returned as it is, a
 * failed one stays failed, and a check whose extraction is already stored is not sent to the model again.
 */
export async function runAiCheck(deps: AiCheckDeps, job: AiCheckJob): Promise<AiCheckResult> {
  const { checkId } = job;
  const record = await deps.store.get(checkId);
  if (record === undefined) throw new CheckNotFound(checkId);
  if (record.status === "completed") return { status: "completed", outcome: record.outcome };
  if (record.status === "failed") return { status: "failed", errorType: "already-failed" };

  const fail = async (errorType: string, willRetry: boolean): Promise<AiCheckResult> => {
    if (!willRetry) await deps.store.fail(checkId, errorType);
    deps.log?.({ event: "ai-check.failed", checkId, errorType, willRetry });
    return { status: "failed", errorType };
  };

  if (record.status === "queued" || record.status === "extracting") {
    try {
      await extract(deps, checkId);
    } catch (error) {
      if (error instanceof PermanentFailure) return fail(error.errorType, false);
      if (error instanceof ModelCallError && !error.transient) return fail(error.errorType, false);
      const errorType = error instanceof ModelCallError ? error.errorType : unexpectedType(error);
      await fail(errorType, job.lastAttempt !== true);
      throw new AiCheckRetry(checkId, errorType);
    }
  }

  let completed;
  try {
    const title = await deps.titleFacts(record.titleId);
    completed = await completeCheck(deps, { checkId, title });
  } catch (error) {
    // The extraction is stored, so the next attempt starts here, without the model.
    const errorType = unexpectedType(error);
    await fail(errorType, job.lastAttempt !== true);
    throw new AiCheckRetry(checkId, errorType);
  }
  deps.log?.({ event: "ai-check.completed", checkId, outcome: completed.outcome });
  return { status: "completed", outcome: completed.outcome };
}
