/**
 * The `ModelClient` for the Anthropic TypeScript SDK (issue #41, steps 4, 6 and 9). Thin: it builds the
 * request, sends it, and turns the response or the error into what `extract.ts` understands.
 *
 * - One request per document, the PDF as a document block, structured output for the document type's
 *   schema, effort `medium`. No tools are passed, so the model can do nothing but answer.
 * - The system prompt and the instructions are the constants of `prompt.ts`. No document text is put
 *   into either.
 * - `maxRetries` is 0: the SDK retries twice by default, and the queue already retries the job twice.
 * - The request goes through `messages.create`, not `messages.parse`: `parse` throws on any answer whose
 *   text is not the expected JSON, which is what a refusal looks like, before the stop reason can be
 *   read. The text is parsed here and checked against the schema in `extract.ts`.
 * - With `serverSideFallback`, the request goes to the beta endpoint with the server's default fallback
 *   chain, and the answer is reported under the model the response says served it.
 */
import Anthropic, { APIConnectionError, APIError, APIUserAbortError } from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

import { ModelCallError, type ModelAnswer, type ModelClient, type ModelRequest } from "./extract.js";
import { instructionsFor, SYSTEM_PROMPT } from "./prompt.js";
import { schemaFor } from "./schemas.js";

export const EXTRACTION_MAX_TOKENS = 16_000;
export const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** How long one request may take. A slow request counts as a lost connection and is retried by the queue. */
export const REQUEST_TIMEOUT_MS = 300_000;

type Request = Anthropic.Messages.MessageCreateParamsNonStreaming;
type BetaRequest = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

/** The request for one document. Pure: the same document and type give the same request. */
export function extractionRequest(model: string, request: ModelRequest): Request {
  const { type, schema } = zodOutputFormat(schemaFor(request.docType));
  return {
    model,
    max_tokens: EXTRACTION_MAX_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: Buffer.from(request.pdf).toString("base64"),
            },
          },
          { type: "text", text: instructionsFor(request.docType) },
        ],
      },
    ],
    output_config: { format: { type, schema }, effort: "medium" },
  };
}

/** The same request with the server's default fallback chain, for the beta endpoint. */
export function fallbackRequest(model: string, request: ModelRequest): BetaRequest {
  return { ...extractionRequest(model, request), betas: [SERVER_SIDE_FALLBACK_BETA], fallbacks: "default" };
}

type AnsweredMessage =
  | Pick<Anthropic.Message, "stop_reason" | "content">
  | Pick<Anthropic.Beta.BetaMessage, "stop_reason" | "content">;

/** What a response means. Anything but a finished answer whose text is JSON is not used. */
export function answerFrom(message: AnsweredMessage, model: string): ModelAnswer {
  if (message.stop_reason === "refusal") return { kind: "refusal", model };
  if (message.stop_reason !== "end_turn") return { kind: "unparseable", model };
  for (const block of message.content) {
    if (block.type !== "text") continue;
    try {
      return { kind: "parsed", model, output: JSON.parse(block.text) as unknown };
    } catch {
      return { kind: "unparseable", model };
    }
  }
  return { kind: "unparseable", model };
}

/**
 * The model that served a response from the beta endpoint: a fallback model if `usage.iterations` has a
 * `fallback_message` entry (that is how the response says a fallback served it), else the model asked.
 */
export function servingModel(message: Pick<Anthropic.Beta.BetaMessage, "model" | "usage">): string {
  let served: string = message.model;
  for (const entry of message.usage.iterations ?? [])
    if (entry.type === "fallback_message") served = entry.model;
  return served;
}

/**
 * An SDK error as the job sees it. Rate limit (429), server errors (500 and above, so also 529
 * overloaded) and a lost or timed-out connection are transient. Every other answer of the API is not.
 * Only the error type and the status are kept: an error's message is never copied.
 */
export function modelCallErrorFrom(error: unknown): ModelCallError {
  if (error instanceof ModelCallError) return error;
  if (error instanceof APIUserAbortError) return new ModelCallError(false, "request_aborted");
  if (error instanceof APIConnectionError) return new ModelCallError(true, "connection_error");
  if (error instanceof APIError && typeof error.status === "number") {
    const transient = error.status === 429 || error.status >= 500;
    return new ModelCallError(transient, error.type ?? `http_${error.status}`, error.status);
  }
  return new ModelCallError(false, "client_error");
}

export type AnthropicClientOptions = {
  /** `ANTHROPIC_API_KEY`, read from the environment by the caller and passed in. Never logged. */
  apiKey: string;
  model: string;
  /** `AI_SERVER_SIDE_FALLBACK=true`. */
  serverSideFallback: boolean;
};

/** The client the worker runs with. Tests never call this: they use a fake `ModelClient`. */
export function createAnthropicModelClient(options: AnthropicClientOptions): ModelClient {
  const client = new Anthropic({ apiKey: options.apiKey, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS });
  return {
    async extract(request) {
      try {
        if (options.serverSideFallback) {
          const message = await client.beta.messages.create(fallbackRequest(options.model, request));
          return answerFrom(message, servingModel(message));
        }
        const message = await client.messages.create(extractionRequest(options.model, request));
        return answerFrom(message, message.model);
      } catch (error) {
        throw modelCallErrorFrom(error);
      }
    },
  };
}
