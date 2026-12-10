import { afterEach, describe, expect, it } from "vitest";

import type { App } from "../src/app.js";
import { incomingRequestId } from "../src/plugins/request-id.js";
import { testApp } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("request IDs", () => {
  it("request_id_echoed_when_valid", async () => {
    const built = await testApp();
    app = built.app;
    for (const id of ["abcd1234", "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c", "A".repeat(64)]) {
      const response = await app.inject({ method: "GET", url: "/v1/ping", headers: { "x-request-id": id } });
      expect(response.headers["x-request-id"]).toBe(id);
    }
    // The same ID is on the request's log line.
    const logged = built.logs.records().filter((line) => line.msg === "request completed");
    expect(logged.map((line) => line.requestId)).toEqual([
      "abcd1234",
      "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c",
      "A".repeat(64),
    ]);
  });

  it("request_id_replaced_when_invalid", async () => {
    const built = await testApp();
    app = built.app;
    const invalid = [
      "short",
      "A".repeat(65),
      "has space in it",
      'quote"and-brace}',
      "new\\nline-escaped",
      "under_score_id",
      "ünïcödé-request",
      "",
    ];
    const seen = new Set<string>();
    for (const id of invalid) {
      const response = await app.inject({ method: "GET", url: "/v1/ping", headers: { "x-request-id": id } });
      const echoed = String(response.headers["x-request-id"]);
      expect(echoed, id).toMatch(UUID);
      seen.add(echoed);
    }
    // A fresh ID each time.
    expect(seen.size).toBe(invalid.length);
    for (const id of invalid.filter((value) => value !== "")) expect(built.logs.text).not.toContain(id);
  });

  it("makes an ID when none is sent, and puts it on error answers too", async () => {
    const built = await testApp();
    app = built.app;
    const ok = await app.inject({ method: "GET", url: "/healthz" });
    expect(ok.headers["x-request-id"]).toMatch(UUID);
    const missing = await app.inject({
      method: "GET",
      url: "/nope",
      headers: { "x-request-id": "abcd-1234" },
    });
    expect(missing.headers["x-request-id"]).toBe("abcd-1234");
    expect(missing.json<{ requestId: string }>().requestId).toBe("abcd-1234");
  });

  it("accepts 8 to 64 letters, digits and hyphens, and nothing else", () => {
    expect(incomingRequestId("a".repeat(8))).toBe("a".repeat(8));
    expect(incomingRequestId("a".repeat(64))).toBe("a".repeat(64));
    expect(incomingRequestId("a".repeat(7))).toBeUndefined();
    expect(incomingRequestId("a".repeat(65))).toBeUndefined();
    expect(incomingRequestId("abcd1234\n")).toBeUndefined();
    expect(incomingRequestId("abcd1234\r\nx-injected: 1")).toBeUndefined();
    expect(incomingRequestId(["abcd1234", "abcd5678"])).toBeUndefined();
    expect(incomingRequestId(undefined)).toBeUndefined();
  });
});
