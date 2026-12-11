import { describe, expect, it } from "vitest";

import {
  AI_CHECK_JOB,
  AI_CHECK_RETRY,
  AiCheckJobData,
  MAX_DOCUMENT_BYTES,
  PDF_MAGIC,
  startsAsPdf,
  utf8,
} from "../src/index.js";

describe("the ai-check job", () => {
  it("is named as DESIGN §8.5 names it, and is tried again twice", () => {
    expect(AI_CHECK_JOB).toBe("ai-check");
    expect(AI_CHECK_RETRY).toEqual({ retryLimit: 2, retryDelaySeconds: 30, retryBackoff: true });
    expect(Object.isFrozen(AI_CHECK_RETRY)).toBe(true);
  });

  it("carries the check's ID and nothing else", () => {
    const checkId = "5e7e0d1b-00c1-4000-8000-000000000001";
    expect(AiCheckJobData.parse({ checkId })).toEqual({ checkId });
    for (const data of [
      {},
      { checkId: "1" },
      { checkId, titleId: "5e".repeat(32) },
      { checkId, blNumber: "X" },
      null,
      checkId,
    ])
      expect(AiCheckJobData.safeParse(data).success, JSON.stringify(data)).toBe(false);
  });
});

describe("a PDF by its first bytes", () => {
  it("begins %PDF-", () => {
    expect(String.fromCharCode(...PDF_MAGIC)).toBe("%PDF-");
    expect(startsAsPdf(utf8("%PDF-1.7\n"))).toBe(true);
    expect(startsAsPdf(utf8("%PDF-"))).toBe(true);
    for (const text of [
      "",
      "%PDF",
      "%pdf-1.7",
      " %PDF-1.7",
      "PK\u0003\u0004",
      "<html>%PDF-",
      "\uFEFF%PDF-1.7",
    ])
      expect(startsAsPdf(utf8(text)), JSON.stringify(text)).toBe(false);
  });

  it("the upload limit is 10 MiB", () => {
    expect(MAX_DOCUMENT_BYTES).toBe(10_485_760);
  });
});
