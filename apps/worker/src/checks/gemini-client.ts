/**
 * The `ModelClient` for Google's Gemini API, the alternative to `anthropic-client.ts` (`AI_PROVIDER=gemini`).
 * Thin, like the Anthropic one: it builds the request, sends it, and turns the response or the error into
 * what `extract.ts` understands. Grounding and the rules decide the check, whichever model reads.
 *
 * - One request per document to `models/{model}:generateContent`, over HTTPS with `fetch`: no SDK, so no
 *   new dependency. The key goes in the `x-goog-api-key` header, never in the URL.
 * - The PDF is sent inline, with the system prompt and the instructions of `prompt.ts`, as for Claude.
 *   No document text is put into either.
 * - Structured output: `responseMimeType: application/json` with the document type's schema as JSON
 *   Schema. The answer is checked against the schema again in `extract.ts`.
 * - No tools are passed. Temperature 0, so the same document reads the same way.
 * - The answer is reported under the model the response names (`modelVersion`), so a report says which
 *   model read the documents.
 */
import { z } from "zod";

import { ModelCallError, type ModelAnswer, type ModelClient, type ModelRequest } from "./extract.js";
import { instructionsFor, SYSTEM_PROMPT } from "./prompt.js";
import { schemaFor } from "./schemas.js";

export const GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_MAX_OUTPUT_TOKENS = 16_000;
/** How long one request may take. A slow request counts as a lost connection and is retried by the queue. */
export const GEMINI_REQUEST_TIMEOUT_MS = 300_000;

/** The JSON Schema of a document type, without the `$schema` line, which the API does not take. */
export function responseSchemaFor(docType: ModelRequest["docType"]): Record<string, unknown> {
  const schema = { ...(z.toJSONSchema(schemaFor(docType)) as Record<string, unknown>) };
  delete schema.$schema;
  return schema;
}

/** The request body for one document. Pure: the same document and type give the same body. */
export function geminiRequest(request: ModelRequest): Record<string, unknown> {
  return {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "application/pdf", data: Buffer.from(request.pdf).toString("base64") } },
          { text: instructionsFor(request.docType) },
        ],
      },
    ],
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: responseSchemaFor(request.docType),
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      temperature: 0,
    },
  };
}

/** The parts of a `generateContent` response this client reads. */
export type GeminiResponse = {
  candidates?: { finishReason?: string; content?: { parts?: { text?: string; thought?: boolean }[] } }[];
  promptFeedback?: { blockReason?: string };
  modelVersion?: string;
};

/** Finish reasons that mean the model would not read the document. */
const REFUSALS = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);

/** What a response means. Anything but a finished answer whose text is JSON is not used. */
export function geminiAnswerFrom(response: GeminiResponse, requestedModel: string): ModelAnswer {
  const model = response.modelVersion ?? requestedModel;
  if (response.promptFeedback?.blockReason !== undefined) return { kind: "refusal", model };
  const [candidate] = response.candidates ?? [];
  if (candidate === undefined) return { kind: "unparseable", model };
  if (candidate.finishReason !== undefined && REFUSALS.has(candidate.finishReason))
    return { kind: "refusal", model };
  if (candidate.finishReason !== "STOP") return { kind: "unparseable", model };
  const text = (candidate.content?.parts ?? [])
    .filter((part) => part.thought !== true && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
  if (text === "") return { kind: "unparseable", model };
  try {
    return { kind: "parsed", model, output: JSON.parse(text) as unknown };
  } catch {
    return { kind: "unparseable", model };
  }
}

/**
 * An HTTP error as the job sees it. Rate limit (429), server errors (500 and above) and a lost or
 * timed-out connection are transient. Every other answer is not. Only Google's status word and the HTTP
 * status are kept: an error's message is never copied.
 */
export function geminiCallError(status: number, body: unknown): ModelCallError {
  const word = (body as { error?: { status?: unknown } } | null)?.error?.status;
  const type = typeof word === "string" ? word.toLowerCase() : `http_${status}`;
  return new ModelCallError(status === 429 || status >= 500, type, status);
}

export type GeminiClientOptions = {
  /** `GEMINI_API_KEY`, read from the environment by the caller and passed in. Never logged. */
  apiKey: string;
  model: string;
  /** For tests. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** For tests. Defaults to `GEMINI_API_URL`. */
  baseUrl?: string;
};

/** The client the worker runs with when `AI_PROVIDER=gemini`. */
export function createGeminiModelClient(options: GeminiClientOptions): ModelClient {
  const send = options.fetch ?? fetch;
  const url = `${options.baseUrl ?? GEMINI_API_URL}/models/${encodeURIComponent(options.model)}:generateContent`;
  return {
    async extract(request) {
      // Built before the call: a fault here is a fault of this code, not a lost connection.
      const body = JSON.stringify(geminiRequest(request));
      let response: Response;
      try {
        response = await send(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey },
          body,
          signal: AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS),
        });
      } catch {
        throw new ModelCallError(true, "connection_error");
      }
      let answer: unknown;
      try {
        answer = await response.json();
      } catch {
        if (!response.ok) throw geminiCallError(response.status, null);
        return { kind: "unparseable", model: options.model };
      }
      if (!response.ok) throw geminiCallError(response.status, answer);
      return geminiAnswerFrom(answer as GeminiResponse, options.model);
    },
  };
}
