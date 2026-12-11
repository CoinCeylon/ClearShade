/**
 * Asking a model to read one document (issue #41, steps 4 and 6; DESIGN §10.1 step 2). The model is
 * reached through `ModelClient`, so that nothing here knows a vendor's SDK, and tests and the job run
 * against a fake. The adapter for the Anthropic SDK is in `anthropic-client.ts`.
 *
 * What a model returns is data read from an uploaded document. It is checked against the schema again
 * here, whatever the client says it already checked, and it decides nothing: grounding and the rules do.
 */
import type { DocumentType } from "@clearshade/shared";

import { parseModelExtraction, type ModelExtraction } from "./schemas.js";

/** One document to read. The PDF is sent as it is; no text of it is put into any prompt. */
export type ModelRequest = { pdf: Uint8Array; docType: DocumentType };

/** What the model gave back. `model` is the model that answered, as the response names it. */
export type ModelAnswer =
  | { kind: "parsed"; model: string; output: unknown }
  | { kind: "refusal"; model: string }
  | { kind: "unparseable"; model: string };

export interface ModelClient {
  /**
   * Sends one document. Resolves with the answer, a refusal or an answer that could not be parsed.
   * Rejects with `ModelCallError` when the call itself failed.
   */
  extract(request: ModelRequest): Promise<ModelAnswer>;
}

const ERROR_TYPE = /^[a-z0-9_-]{1,64}$/;

/**
 * A call to the model failed. Carries a short error type and the HTTP status only: never the message
 * of the underlying error, which may repeat part of the request.
 *  - `transient`: rate limit, server error, overload or a lost connection. The job throws, and the queue
 *    runs it again.
 *  - not transient: any other refusal of the request. The check is marked `failed` and is not retried.
 */
export class ModelCallError extends Error {
  override readonly name = "ModelCallError";
  readonly errorType: string;
  constructor(
    readonly transient: boolean,
    errorType: string,
    readonly status: number | null = null,
  ) {
    const type = ERROR_TYPE.test(errorType) ? errorType : "unknown_error";
    super(`the model call failed: ${type}${status === null ? "" : ` (HTTP ${status})`}`);
    this.errorType = type;
  }
}

/** A model name as a report may carry it: plain characters, at most 100. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,99}$/;

/** True if `answered` is the requested model: the same name, or that name with a date (`-YYYYMMDD`). */
export function isRequestedModel(requested: string, answered: string): boolean {
  if (answered === requested) return true;
  return answered.startsWith(`${requested}-`) && /^\d{8}$/.test(answered.slice(requested.length + 1));
}

export type ExtractOptions = {
  /** The model that was asked. */
  model: string;
  /**
   * True when server-side fallbacks are on, so that another model may have answered. The answer is then
   * used under that model's name. When false, an answer from any other model is not used.
   */
  allowOtherModels: boolean;
};

export type DocumentExtraction =
  | { status: "extracted"; model: string; extraction: ModelExtraction }
  | { status: "needs_human_review"; reason: "refusal" | "unparseable" | "unexpected_model" };

/** Whether an answer under this model name may be used. */
export function acceptsModel(options: ExtractOptions, answered: string): boolean {
  if (!MODEL_NAME.test(answered)) return false;
  return options.allowOtherModels || isRequestedModel(options.model, answered);
}

/**
 * Reads one document with the model. A refusal, an answer that does not fit the schema and an answer
 * from a model that was not asked all give `needs_human_review`: the document is left for a person and
 * the check goes on with the others. `ModelCallError` is passed on for the job to act on.
 */
export async function extractDocument(
  client: ModelClient,
  request: ModelRequest,
  options: ExtractOptions,
): Promise<DocumentExtraction> {
  const answer = await client.extract(request);
  if (answer.kind === "refusal") return { status: "needs_human_review", reason: "refusal" };
  if (answer.kind !== "parsed") return { status: "needs_human_review", reason: "unparseable" };
  if (typeof answer.model !== "string" || !acceptsModel(options, answer.model))
    return { status: "needs_human_review", reason: "unexpected_model" };
  const extraction = parseModelExtraction(request.docType, answer.output);
  if (extraction === undefined) return { status: "needs_human_review", reason: "unparseable" };
  return { status: "extracted", model: answer.model, extraction };
}
