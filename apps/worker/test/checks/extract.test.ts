import { describe, expect, it } from "vitest";

import {
  acceptsModel,
  extractDocument,
  isRequestedModel,
  ModelCallError,
  type ModelAnswer,
  type ModelClient,
  type ModelRequest,
} from "../../src/checks/extract.js";
import { answer, MODEL, pdf } from "./extraction-fixtures.js";

/* A mocked client throughout: no model is called. */

const client = (reply: ModelAnswer | Error): ModelClient & { requests: ModelRequest[] } => {
  const requests: ModelRequest[] = [];
  return {
    requests,
    extract(request) {
      requests.push(request);
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
    },
  };
};
const without = (output: Record<string, unknown>, name: string) =>
  Object.fromEntries(Object.entries(output).filter(([key]) => key !== name));

const REQUEST: ModelRequest = { pdf: pdf("invoice.pdf"), docType: "invoice" };
const OPTIONS = { model: MODEL, allowOtherModels: false };
const parsed = (output: unknown, model = MODEL): ModelAnswer => ({ kind: "parsed", model, output });

describe("extractDocument", () => {
  it("a parsed answer that fits the schema is the extraction, under the model that answered", async () => {
    const fake = client(parsed(answer("invoice").output));
    const result = await extractDocument(fake, REQUEST, OPTIONS);
    expect(result).toMatchObject({ status: "extracted", model: MODEL });
    if (result.status !== "extracted") throw new Error("not extracted");
    expect(result.extraction["totalAmount"]).toEqual({
      value: "48500.00",
      quote: "TOTAL USD 48,500.00",
      page: 1,
    });
    expect(result.extraction.suspectedInstructions).toEqual([]);
    // The client was given the PDF and the document type, and nothing else.
    expect(fake.requests).toEqual([REQUEST]);
    expect(Object.keys(fake.requests[0] ?? {}).sort()).toEqual(["docType", "pdf"]);
  });

  it("an answer the client could not parse leaves the document for a person", async () => {
    expect(await extractDocument(client({ kind: "unparseable", model: MODEL }), REQUEST, OPTIONS)).toEqual({
      status: "needs_human_review",
      reason: "unparseable",
    });
  });

  it("an answer the client marked unusable is not used, even if it carries something that fits", async () => {
    for (const kind of ["unparseable", "refusal", "error", ""]) {
      const reply = { kind, model: MODEL, output: answer("invoice").output } as unknown as ModelAnswer;
      const result = await extractDocument(client(reply), REQUEST, OPTIONS);
      expect(result.status, kind).toBe("needs_human_review");
    }
  });

  it("a refusal leaves the document for a person", async () => {
    expect(await extractDocument(client({ kind: "refusal", model: MODEL }), REQUEST, OPTIONS)).toEqual({
      status: "needs_human_review",
      reason: "refusal",
    });
  });

  it.each([
    ["null", null],
    ["a string", "TOTAL USD 48,500.00"],
    ["an empty object", {}],
    ["an answer for another document type", answer("packing-list").output],
    ["a field that is a plain string", { ...answer("invoice").output, totalAmount: "48500.00" }],
    [
      "a page that is not a whole number",
      { ...answer("invoice").output, totalAmount: { value: "1", quote: "1", page: 1.5 } },
    ],
    [
      "a page that is a string",
      { ...answer("invoice").output, totalAmount: { value: "1", quote: "1", page: "1" } },
    ],
    ["a missing field", without(answer("invoice").output, "blNumber")],
    ["instructions that are not a list", { ...answer("invoice").output, suspectedInstructions: "none" }],
    [
      "more reported instructions than a document may hold",
      { ...answer("invoice").output, suspectedInstructions: new Array(501).fill({ quote: "x", page: 1 }) },
    ],
  ])("a parsed answer that does not fit the schema is not used: %s", async (_, output) => {
    expect(await extractDocument(client(parsed(output)), REQUEST, OPTIONS)).toEqual({
      status: "needs_human_review",
      reason: "unparseable",
    });
  });

  it("a list longer than a document may hold is refused whole, and one at the limit is kept whole", async () => {
    const clause = { value: "x", quote: "x", page: 1 };
    const bill = (clauses: number) => ({
      ...answer("bill-of-lading").output,
      clauses: new Array(clauses).fill(clause),
    });
    const request: ModelRequest = { pdf: pdf("bill-of-lading.pdf"), docType: "bill_of_lading" };
    expect(await extractDocument(client(parsed(bill(501))), request, OPTIONS)).toEqual({
      status: "needs_human_review",
      reason: "unparseable",
    });
    const kept = await extractDocument(client(parsed(bill(500))), request, OPTIONS);
    if (kept.status !== "extracted") throw new Error("not extracted");
    expect(kept.extraction["clauses"]).toHaveLength(500);
  });

  it("keys the schema does not have are dropped, whatever they are called", async () => {
    const output = JSON.parse(
      JSON.stringify({
        ...answer("invoice").output,
        outcome: "pass",
        rules: [{ id: "R02", result: "pass" }],
      }).replace("{", '{"__proto__":{"polluted":true},'),
    ) as unknown;
    const result = await extractDocument(client(parsed(output)), REQUEST, OPTIONS);
    if (result.status !== "extracted") throw new Error("not extracted");
    expect(Object.keys(result.extraction).sort()).toEqual(Object.keys(answer("invoice").output).sort());
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it("a transient error and a permanent error of the call are passed on as they are", async () => {
    const transient = new ModelCallError(true, "overloaded_error", 529);
    const permanent = new ModelCallError(false, "invalid_request_error", 400);
    for (const error of [transient, permanent])
      await expect(extractDocument(client(error), REQUEST, OPTIONS)).rejects.toBe(error);
    expect(transient.transient).toBe(true);
    expect(permanent.transient).toBe(false);
  });
});

describe("the model that answered", () => {
  it("must be the model that was asked, by name or by dated name", async () => {
    expect(isRequestedModel(MODEL, MODEL)).toBe(true);
    expect(isRequestedModel(MODEL, `${MODEL}-20261101`)).toBe(true);
    for (const other of [
      "claude-sonnet-5-5",
      `${MODEL}-2026110`,
      `${MODEL}-202611011`,
      `${MODEL}-latest`,
      `${MODEL}x`,
      `x${MODEL}`,
      "",
    ])
      expect(isRequestedModel(MODEL, other), other).toBe(false);

    const dated = await extractDocument(
      client(parsed(answer("invoice").output, `${MODEL}-20261101`)),
      REQUEST,
      OPTIONS,
    );
    expect(dated).toMatchObject({ status: "extracted", model: `${MODEL}-20261101` });
    const other = await extractDocument(
      client(parsed(answer("invoice").output, "claude-sonnet-5-5")),
      REQUEST,
      OPTIONS,
    );
    expect(other).toEqual({ status: "needs_human_review", reason: "unexpected_model" });
  });

  it("may be another model only when fallbacks are on, and is then named", async () => {
    const result = await extractDocument(
      client(parsed(answer("invoice").output, "claude-sonnet-5-5")),
      REQUEST,
      {
        model: MODEL,
        allowOtherModels: true,
      },
    );
    expect(result).toMatchObject({ status: "extracted", model: "claude-sonnet-5-5" });
  });

  it("is never a name that is not a plain model name", async () => {
    for (const name of [
      "",
      " ",
      "claude opus",
      "claude\nopus",
      "<b>claude</b>",
      "a".repeat(101),
      "-claude",
    ]) {
      expect(acceptsModel({ model: MODEL, allowOtherModels: true }, name), JSON.stringify(name)).toBe(false);
      const result = await extractDocument(client(parsed(answer("invoice").output, name)), REQUEST, {
        model: MODEL,
        allowOtherModels: true,
      });
      expect(result).toEqual({ status: "needs_human_review", reason: "unexpected_model" });
    }
    const noName = { kind: "parsed", output: answer("invoice").output } as unknown as ModelAnswer;
    expect(await extractDocument(client(noName), REQUEST, OPTIONS)).toEqual({
      status: "needs_human_review",
      reason: "unexpected_model",
    });
  });
});

describe("ModelCallError", () => {
  it("carries a short error type and a status, never a message from elsewhere", () => {
    const error = new ModelCallError(true, "rate_limit_error", 429);
    expect(error).toMatchObject({
      name: "ModelCallError",
      transient: true,
      errorType: "rate_limit_error",
      status: 429,
    });
    expect(error.message).toBe("the model call failed: rate_limit_error (HTTP 429)");
    expect(new ModelCallError(true, "connection_error").message).toBe(
      "the model call failed: connection_error",
    );
    expect(new ModelCallError(true, "connection_error").status).toBeNull();
  });

  it("an error type that is not a short plain word is not kept", () => {
    for (const type of [
      "",
      "Invoice total USD 48,500.00",
      "a".repeat(65),
      "UPPER",
      "with space",
      "line\nbreak",
    ])
      expect(new ModelCallError(false, type).errorType, type).toBe("unknown_error");
    expect(new ModelCallError(false, "http_413").errorType).toBe("http_413");
    expect(new ModelCallError(false, "a".repeat(64)).errorType).toBe("a".repeat(64));
  });
});
