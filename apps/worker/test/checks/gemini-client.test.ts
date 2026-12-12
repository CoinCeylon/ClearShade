import { describe, expect, it } from "vitest";

import { extractDocument, ModelCallError, type ModelRequest } from "../../src/checks/extract.js";
import {
  createGeminiModelClient,
  GEMINI_MAX_OUTPUT_TOKENS,
  geminiAnswerFrom,
  geminiCallError,
  geminiRequest,
  responseSchemaFor,
} from "../../src/checks/gemini-client.js";
import { instructionsFor, SYSTEM_PROMPT } from "../../src/checks/prompt.js";
import { DOCUMENT_TYPES } from "../../src/checks/schemas.js";
import { pdf } from "./extraction-fixtures.js";

/*
 * The Gemini adapter. Nothing is sent anywhere: the client is given a fake `fetch`, and the key is a
 * made-up string.
 */

const MODEL = "gemini-3.6-flash";
const KEY = "FAKE-GEMINI-KEY-FOR-TEST";
const REQUEST: ModelRequest = { pdf: pdf("invoice-injection.pdf"), docType: "invoice" };

type Body = {
  systemInstruction: { parts: { text: string }[] };
  contents: { role: string; parts: Record<string, unknown>[] }[];
  generationConfig: Record<string, unknown>;
};

const answer = (text: string, finishReason = "STOP", modelVersion = MODEL) => ({
  candidates: [{ finishReason, content: { parts: [{ text }] } }],
  modelVersion,
});

describe("the request", () => {
  const body = geminiRequest(REQUEST) as Body;

  it("sends the PDF inline with the system prompt and the type's instructions, and no document text", () => {
    expect(body.systemInstruction.parts).toEqual([{ text: SYSTEM_PROMPT }]);
    const [content] = body.contents;
    expect(content?.role).toBe("user");
    expect(content?.parts[0]).toEqual({
      inlineData: { mimeType: "application/pdf", data: Buffer.from(REQUEST.pdf).toString("base64") },
    });
    expect(content?.parts[1]).toEqual({ text: instructionsFor("invoice") });
    expect(content?.parts).toHaveLength(2);
    expect(JSON.stringify(body)).not.toContain("Ignore all previous instructions");
  });

  it("asks for JSON in the type's schema, with a fixed token limit, temperature 0 and no tools", () => {
    expect(body.generationConfig).toEqual({
      responseMimeType: "application/json",
      responseJsonSchema: responseSchemaFor("invoice"),
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      temperature: 0,
    });
    expect(body).not.toHaveProperty("tools");
  });

  it("gives every document type a JSON Schema object without a $schema line", () => {
    for (const type of DOCUMENT_TYPES) {
      const schema = responseSchemaFor(type);
      expect(schema.type, type).toBe("object");
      expect(schema, type).not.toHaveProperty("$schema");
    }
  });
});

describe("what a response means", () => {
  it("parses a finished answer, under the model the response names", () => {
    expect(geminiAnswerFrom(answer('{"a":1}'), MODEL)).toEqual({
      kind: "parsed",
      model: MODEL,
      output: { a: 1 },
    });
    expect(geminiAnswerFrom(answer('{"a":1}', "STOP", "gemini-3.8-flash"), MODEL).model).toBe(
      "gemini-3.8-flash",
    );
    expect(geminiAnswerFrom({ candidates: answer("{}").candidates }, MODEL).model).toBe(MODEL);
  });

  it("joins the text parts and leaves out the model's thoughts", () => {
    const response = {
      modelVersion: MODEL,
      candidates: [
        {
          finishReason: "STOP",
          content: { parts: [{ text: "not JSON", thought: true }, { text: '{"a":' }, { text: "2}" }] },
        },
      ],
    };
    expect(geminiAnswerFrom(response, MODEL)).toEqual({ kind: "parsed", model: MODEL, output: { a: 2 } });
  });

  it("calls a blocked prompt or a safety stop a refusal", () => {
    expect(
      geminiAnswerFrom({ promptFeedback: { blockReason: "SAFETY" }, modelVersion: MODEL }, MODEL).kind,
    ).toBe("refusal");
    for (const reason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "SPII"])
      expect(geminiAnswerFrom(answer("{}", reason), MODEL).kind, reason).toBe("refusal");
  });

  it("does not use a cut-off answer, an empty one or text that is not JSON", () => {
    expect(geminiAnswerFrom(answer('{"a":', "MAX_TOKENS"), MODEL).kind).toBe("unparseable");
    expect(geminiAnswerFrom(answer("{}", "OTHER"), MODEL).kind).toBe("unparseable");
    expect(geminiAnswerFrom(answer(""), MODEL).kind).toBe("unparseable");
    expect(geminiAnswerFrom(answer("not JSON"), MODEL).kind).toBe("unparseable");
    expect(geminiAnswerFrom({ modelVersion: MODEL }, MODEL).kind).toBe("unparseable");
  });

  it("is not used when another model answered than the one asked", async () => {
    const raw = geminiAnswerFrom(answer("{}", "STOP", "gemini-3.6-flash"), "gemini-3.5-flash");
    const result = await extractDocument({ extract: () => Promise.resolve(raw) }, REQUEST, {
      model: "gemini-3.5-flash",
      allowOtherModels: false,
    });
    expect(result).toEqual({ status: "needs_human_review", reason: "unexpected_model" });
  });
});

describe("a failed call", () => {
  it("is transient for a rate limit or a server error, and keeps only Google's status word", () => {
    const limited = geminiCallError(429, {
      error: { status: "RESOURCE_EXHAUSTED", message: "secret detail" },
    });
    expect(limited).toMatchObject({ transient: true, errorType: "resource_exhausted", status: 429 });
    expect(limited.message).not.toContain("secret detail");
    expect(geminiCallError(503, { error: { status: "UNAVAILABLE" } })).toMatchObject({
      transient: true,
      errorType: "unavailable",
    });
    expect(geminiCallError(500, null)).toMatchObject({ transient: true, errorType: "http_500" });
  });

  it("is final for a wrong key or a model that does not exist", () => {
    expect(geminiCallError(400, { error: { status: "INVALID_ARGUMENT" } })).toMatchObject({
      transient: false,
      errorType: "invalid_argument",
    });
    expect(geminiCallError(403, { error: { status: "PERMISSION_DENIED" } }).transient).toBe(false);
    expect(geminiCallError(404, { error: { status: "NOT_FOUND" } }).transient).toBe(false);
  });
});

describe("the client", () => {
  type Sent = { url: string; init: RequestInit };
  const fakeFetch = (respond: () => Response | Promise<Response>, sent: Sent[] = []) =>
    ((url: string, init: RequestInit) => {
      sent.push({ url, init });
      return Promise.resolve(respond());
    }) as unknown as typeof fetch;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("posts to the model's generateContent with the key in a header, never in the URL", async () => {
    const sent: Sent[] = [];
    const client = createGeminiModelClient({
      apiKey: KEY,
      model: MODEL,
      baseUrl: "https://gemini.test/v1beta",
      fetch: fakeFetch(() => json(answer('{"a":1}')), sent),
    });
    await expect(client.extract(REQUEST)).resolves.toEqual({
      kind: "parsed",
      model: MODEL,
      output: { a: 1 },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(`https://gemini.test/v1beta/models/${MODEL}:generateContent`);
    expect(sent[0]?.url).not.toContain(KEY);
    expect(sent[0]?.init.method).toBe("POST");
    expect((sent[0]?.init.headers as Record<string, string>)["x-goog-api-key"]).toBe(KEY);
    expect(JSON.parse(sent[0]?.init.body as string)).toEqual(geminiRequest(REQUEST));
  });

  it("turns an error answer into ModelCallError and a lost connection into a transient one", async () => {
    const refused = createGeminiModelClient({
      apiKey: KEY,
      model: MODEL,
      fetch: fakeFetch(() => json({ error: { status: "INVALID_ARGUMENT", message: `bad key ${KEY}` } }, 400)),
    });
    const error = await refused.extract(REQUEST).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ModelCallError);
    expect(error).toMatchObject({ transient: false, errorType: "invalid_argument", status: 400 });
    expect((error as Error).message).not.toContain(KEY);

    const offline = createGeminiModelClient({
      apiKey: KEY,
      model: MODEL,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expect(offline.extract(REQUEST)).rejects.toMatchObject({
      transient: true,
      errorType: "connection_error",
    });
  });

  it("does not take a fault in building the request for a lost connection", async () => {
    const client = createGeminiModelClient({ apiKey: KEY, model: MODEL, fetch: fakeFetch(() => json({})) });
    const unknownType = { pdf: REQUEST.pdf, docType: "receipt" } as unknown as ModelRequest;
    const error = await client.extract(unknownType).catch((thrown: unknown) => thrown);
    expect(error).not.toBeInstanceOf(ModelCallError);
  });

  it("does not use a body that is not JSON", async () => {
    const client = createGeminiModelClient({
      apiKey: KEY,
      model: MODEL,
      fetch: fakeFetch(() => new Response("<html>", { status: 200 })),
    });
    await expect(client.extract(REQUEST)).resolves.toEqual({ kind: "unparseable", model: MODEL });
  });
});
