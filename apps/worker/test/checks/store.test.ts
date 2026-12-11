import type { PendingCheck } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { cacheKeyText, InMemoryExtractionCache } from "../../src/checks/extraction-cache.js";
import { CheckNotFound, CheckStatusConflict, InMemoryCheckStore } from "../../src/checks/store.js";
import { consistent, TITLE_ID } from "./fixtures.js";

const ID = "0b0e7c5e-6f0e-4c7e-9d59-6f8a3d5b1a01";
const pending = (status: PendingCheck["status"]): PendingCheck => ({
  id: ID,
  titleId: TITLE_ID,
  requestedByOrganisationId: "5a1f2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b",
  createdAt: "2026-12-12T07:59:00.000Z",
  status,
  extraction: null,
});
const REF = {
  documentId: "d0c00000-0000-4000-8000-000000000001",
  type: "invoice",
  sha256: "ab".repeat(32),
} as const;

describe("the check store, as the extraction job uses it", () => {
  it("keeps the documents a check was started on, as its own copy", async () => {
    const store = new InMemoryCheckStore();
    const refs = [{ ...REF }];
    store.put(pending("queued"), refs);
    refs[0] = { ...REF, sha256: "cd".repeat(32) };
    const read = await store.documentsOf(ID);
    expect(read).toEqual([REF]);
    read.pop();
    expect(await store.documentsOf(ID)).toEqual([REF]);
    await expect(store.documentsOf("0b0e7c5e-6f0e-4c7e-9d59-6f8a3d5b1aff")).rejects.toBeInstanceOf(
      CheckNotFound,
    );
    expect(() => new InMemoryCheckStore().put(pending("queued"), [{ ...REF, sha256: "nope" }])).toThrow();
  });

  it("moves a check from queued to extracting to extracted, and records each status", async () => {
    const store = new InMemoryCheckStore();
    store.put(pending("queued"), [REF]);
    await store.markExtracting(ID);
    await store.markExtracting(ID);
    await store.saveExtraction(ID, consistent(), "extracted");
    expect(store.statusesOf(ID)).toEqual(["queued", "extracting", "extracting", "extracted"]);
    const check = await store.get(ID);
    expect(check).toMatchObject({ status: "extracted" });
    expect(check?.extraction).toEqual(consistent());
  });

  it("refuses a change from a status that cannot make it, with a rejected promise", async () => {
    const store = new InMemoryCheckStore();
    store.put(pending("queued"), [REF]);
    await expect(store.saveExtraction(ID, consistent(), "extracted")).rejects.toBeInstanceOf(
      CheckStatusConflict,
    );
    await store.markExtracting(ID);
    // An extraction that is not one is refused, and the check stays as it was.
    await expect(store.saveExtraction(ID, { model: "", documents: [] }, "extracted")).rejects.toBeInstanceOf(
      Error,
    );
    expect((await store.get(ID))?.status).toBe("extracting");
    await store.saveExtraction(ID, consistent(), "needs_review");
    await expect(store.markExtracting(ID)).rejects.toThrow("is needs_review: it cannot become extracting");
    await expect(store.saveExtraction(ID, consistent(), "extracted")).rejects.toBeInstanceOf(
      CheckStatusConflict,
    );
    await expect(store.markExtracting("0b0e7c5e-6f0e-4c7e-9d59-6f8a3d5b1aff")).rejects.toBeInstanceOf(
      CheckNotFound,
    );
    expect(store.statusesOf(ID)).toEqual(["queued", "extracting", "needs_review"]);
  });

  it("fails a check from any status with a short error type, and keeps it failed", async () => {
    for (const from of ["queued", "extracting", "extracted", "needs_review", "failed"] as const) {
      const store = new InMemoryCheckStore();
      store.put({
        ...pending(from),
        extraction: from === "extracted" || from === "needs_review" ? consistent() : null,
      });
      await store.fail(ID, "overloaded_error");
      expect((await store.get(ID))?.status).toBe("failed");
      expect(store.failureOf(ID)).toBe("overloaded_error");
      await expect(store.markExtracting(ID)).rejects.toBeInstanceOf(CheckStatusConflict);
    }
    expect(new InMemoryCheckStore().failureOf(ID)).toBeUndefined();
  });
});

describe("the cache of model answers", () => {
  const key = {
    sha256: "ab".repeat(32),
    docType: "invoice",
    promptVersion: "2026.12.1",
    model: "claude-opus-5-5",
  } as const;

  it("returns what was set under exactly that key, as a copy", async () => {
    const cache = new InMemoryExtractionCache();
    expect(await cache.get(key)).toBeUndefined();
    const stored = { model: "claude-opus-5-5", output: { a: [1] } };
    await cache.set(key, stored);
    stored.output.a.push(2);
    const read = await cache.get(key);
    expect(read).toEqual({ model: "claude-opus-5-5", output: { a: [1] } });
    (read?.output as { a: number[] }).a.push(3);
    expect(await cache.get(key)).toEqual({ model: "claude-opus-5-5", output: { a: [1] } });
    expect(cache.size).toBe(1);
  });

  it("no two keys share a text, whatever their parts hold", () => {
    expect(cacheKeyText(key)).toBe(`["${"ab".repeat(32)}","invoice","2026.12.1","claude-opus-5-5"]`);
    const a = cacheKeyText({ ...key, promptVersion: "1", model: '2","3' });
    const b = cacheKeyText({ ...key, promptVersion: '1","2', model: "3" });
    expect(a).not.toBe(b);
  });
});
