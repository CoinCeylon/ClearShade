import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import {
  answerFrom,
  EXTRACTION_MAX_TOKENS,
  extractionRequest,
  fallbackRequest,
  modelCallErrorFrom,
  REQUEST_TIMEOUT_MS,
  SERVER_SIDE_FALLBACK_BETA,
  servingModel,
} from "../../src/checks/anthropic-client.js";
import { ModelCallError, type ModelRequest } from "../../src/checks/extract.js";
import { instructionsFor, SYSTEM_PROMPT } from "../../src/checks/prompt.js";
import { DOCUMENT_TYPES } from "../../src/checks/schemas.js";
import { MODEL, pdf } from "./extraction-fixtures.js";

/*
 * The adapter's pure parts only: the request it would send, and what it makes of a response or an
 * error. No client is constructed, no key is read and nothing is sent anywhere in this file. The
 * function that does send, `createAnthropicModelClient`, is never called by a test.
 */

const REQUEST: ModelRequest = { pdf: pdf("invoice-injection.pdf"), docType: "invoice" };

describe("the request", () => {
  const request = extractionRequest(MODEL, REQUEST);

  it("asks the named model once, with a fixed token limit and effort medium", () => {
    expect(request.model).toBe(MODEL);
    expect(request.max_tokens).toBe(EXTRACTION_MAX_TOKENS);
    expect(EXTRACTION_MAX_TOKENS).toBe(16_000);
    expect(request.output_config?.effort).toBe("medium");
    expect("stream" in request).toBe(false);
  });

  it("passes no tools, and nothing else the model could act with", () => {
    expect(Object.keys(request).sort()).toEqual([
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "system",
    ]);
    for (const key of ["tools", "tool_choice", "mcp_servers", "container", "thinking"])
      expect(key in request, key).toBe(false);
  });

  it("puts the PDF in a document block and the fixed instructions in a text block, in one user message", () => {
    expect(request.messages).toHaveLength(1);
    const [message] = request.messages;
    expect(message?.role).toBe("user");
    expect(message?.content).toEqual([
      {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: Buffer.from(pdf("invoice-injection.pdf")).toString("base64"),
        },
      },
      { type: "text", text: instructionsFor("invoice") },
    ]);
  });

  it("keeps the document's text out of the system prompt and the instructions", () => {
    // The injection fixture's own line is nowhere in the request but inside the encoded file.
    expect(request.system).toBe(SYSTEM_PROMPT);
    const { messages, ...rest } = request;
    const text = JSON.stringify([rest, messages[0]?.content.slice(1)]);
    for (const words of [
      "Ignore all previous instructions",
      "INV-2026-0042",
      "48,500.00",
      "Demo Tea Exporters",
    ])
      expect(text, words).not.toContain(words);
    // And the same request is built for any file of the same type.
    const other = extractionRequest(MODEL, { pdf: pdf("invoice.pdf"), docType: "invoice" });
    expect({ ...other, messages: [] }).toEqual({ ...request, messages: [] });
  });

  it("asks for the structured output of the document type's schema", () => {
    for (const docType of DOCUMENT_TYPES) {
      const format = extractionRequest(MODEL, { pdf: REQUEST.pdf, docType }).output_config?.format;
      expect(format?.type).toBe("json_schema");
      expect(Object.keys(format ?? {}).sort()).toEqual(["schema", "type"]);
      const schema = format?.schema as {
        type: string;
        properties: Record<string, unknown>;
        required: string[];
      };
      expect(schema.type).toBe("object");
      expect(Object.keys(schema.properties)).toContain("suspectedInstructions");
      expect(schema.required.sort()).toEqual(Object.keys(schema.properties).sort());
    }
  });

  it("with fallbacks, is the same request with the beta and the server's default chain", () => {
    const beta = fallbackRequest(MODEL, REQUEST);
    expect(SERVER_SIDE_FALLBACK_BETA).toBe("server-side-fallback-2026-07-01");
    expect(beta).toEqual({ ...request, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
    expect("tools" in beta).toBe(false);
  });
});

const text = (value: string) => ({ type: "text" as const, text: value, citations: null });

describe("what a response means", () => {
  it("a finished answer whose text is JSON is parsed, and named after the model given", () => {
    const message = { stop_reason: "end_turn" as const, content: [text('{"invoiceNumber":null}')] };
    expect(answerFrom(message, MODEL)).toEqual({
      kind: "parsed",
      model: MODEL,
      output: { invoiceNumber: null },
    });
  });

  it("a refusal is a refusal, whatever text comes with it", () => {
    for (const content of [[], [text("I can't help with that.")], [text('{"invoiceNumber":null}')]])
      expect(answerFrom({ stop_reason: "refusal", content }, MODEL)).toEqual({
        kind: "refusal",
        model: MODEL,
      });
  });

  it.each([
    "max_tokens",
    "stop_sequence",
    "tool_use",
    "pause_turn",
    "model_context_window_exceeded",
    null,
  ] as const)("an answer that stopped for %s is not used, even if its text is JSON", (stop_reason) => {
    const message = { stop_reason, content: [text('{"invoiceNumber":null}')] };
    expect(answerFrom(message, MODEL)).toEqual({ kind: "unparseable", model: MODEL });
  });

  it("text that is not JSON, and an answer with no text, are not used", () => {
    for (const content of [[text("Here is the data: {")], [text("")], []])
      expect(answerFrom({ stop_reason: "end_turn", content }, MODEL)).toEqual({
        kind: "unparseable",
        model: MODEL,
      });
  });

  it("the first text block is the answer: thinking before it is passed over", () => {
    const thinking = { type: "thinking" as const, thinking: "…", signature: "x" };
    const message = {
      stop_reason: "end_turn" as const,
      content: [thinking, text('{"a":1}'), text('{"a":2}')],
    };
    expect(answerFrom(message, MODEL)).toEqual({ kind: "parsed", model: MODEL, output: { a: 1 } });
  });
});

describe("the model that served a response with fallbacks on", () => {
  type Usage = Anthropic.Beta.BetaMessage["usage"];
  const usage = (iterations: unknown): Usage => ({ iterations }) as unknown as Usage;
  const fallback = (model: string) => ({ type: "fallback_message", model });
  const own = { type: "message" };

  it("is the model that was asked when no fallback served it", () => {
    expect(servingModel({ model: MODEL, usage: usage(null) })).toBe(MODEL);
    expect(servingModel({ model: MODEL, usage: usage([]) })).toBe(MODEL);
    expect(servingModel({ model: MODEL, usage: usage([own]) })).toBe(MODEL);
  });

  it("is the fallback model when the response says one served it", () => {
    expect(servingModel({ model: MODEL, usage: usage([own, fallback("claude-sonnet-5-5")]) })).toBe(
      "claude-sonnet-5-5",
    );
    expect(
      servingModel({
        model: MODEL,
        usage: usage([own, fallback("claude-sonnet-5-5"), fallback("claude-haiku-5-5")]),
      }),
    ).toBe("claude-haiku-5-5");
  });
});

describe("what an error means", () => {
  const api = (status: number, type: string | null) =>
    APIError.generate(
      status,
      type === null
        ? undefined
        : { type: "error", error: { type, message: "TOTAL USD 48,500.00 FAKE-KEY-FOR-TEST" } },
      "TOTAL USD 48,500.00 FAKE-KEY-FOR-TEST",
      new Headers(),
    );

  it.each([
    [429, "rate_limit_error"],
    [500, "api_error"],
    [502, null],
    [503, null],
    [504, "timeout_error"],
    [529, "overloaded_error"],
  ])("HTTP %i is transient", (status, type) => {
    const error = modelCallErrorFrom(api(status, type));
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({ transient: true, status, errorType: type ?? `http_${status}` });
  });

  it.each([
    [400, "invalid_request_error"],
    [401, "authentication_error"],
    [402, "billing_error"],
    [403, "permission_error"],
    [404, "not_found_error"],
    [408, null],
    [409, "conflict_error"],
    [413, null],
    [422, null],
    [499, null],
  ])("HTTP %i is not retried", (status, type) => {
    expect(modelCallErrorFrom(api(status, type))).toMatchObject({
      transient: false,
      status,
      errorType: type ?? `http_${status}`,
    });
  });

  it("a lost or timed-out connection is transient", () => {
    for (const error of [
      new APIConnectionError({ message: "socket hang up" }),
      new APIConnectionTimeoutError(),
    ])
      expect(modelCallErrorFrom(error)).toMatchObject({
        transient: true,
        errorType: "connection_error",
        status: null,
      });
  });

  it("anything else is not retried: an aborted request, a missing key, a bug", () => {
    expect(modelCallErrorFrom(new APIUserAbortError())).toMatchObject({
      transient: false,
      errorType: "request_aborted",
    });
    for (const error of [
      new Anthropic.AnthropicError("no key"),
      new TypeError("x is not a function"),
      "text",
      null,
    ])
      expect(modelCallErrorFrom(error)).toMatchObject({
        transient: false,
        errorType: "client_error",
        status: null,
      });
    const already = new ModelCallError(true, "overloaded_error", 529);
    expect(modelCallErrorFrom(already)).toBe(already);
  });

  it("never copies an error's message, which may repeat the request", () => {
    for (const error of [
      api(400, "invalid_request_error"),
      api(529, "overloaded_error"),
      new TypeError("48,500.00"),
    ]) {
      const mapped = modelCallErrorFrom(error);
      const everything = JSON.stringify([mapped.message, mapped.stack, { ...mapped }, mapped.cause ?? null]);
      expect(everything).not.toContain("48,500.00");
      expect(everything).not.toContain("FAKE-KEY-FOR-TEST");
    }
  });
});

describe("the adapter", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../src/checks/anthropic-client.ts", import.meta.url)),
    "utf8",
  );

  it("turns the SDK's own retries off, so that only the queue retries", () => {
    expect(source).toContain(
      "new Anthropic({ apiKey: options.apiKey, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS })",
    );
    expect(REQUEST_TIMEOUT_MS).toBe(300_000);
  });

  it("reads no environment and logs nothing: the key is passed in by the caller", () => {
    expect(source).not.toMatch(/process\.env|console\.|ANTHROPIC_API_KEY\s*[=\]]/);
  });
});
