import { describe, expect, it } from "vitest";

import { webhookTarget, type Lookup } from "../../src/webhooks/ssrf.js";

const publicLookup: Lookup = () => Promise.resolve(["93.184.216.34"]);
const privateLookup: Lookup = () => Promise.resolve(["10.1.2.3"]);

describe("webhook addresses", () => {
  it.each([
    ["http://example.com/hook", false],
    ["https://169.254.169.254/", false],
    ["https://10.0.0.1/hook", false],
    ["https://127.0.0.1/hook", false],
    ["http://127.0.0.1/hook", false],
  ])("refuses %s outside demo mode", async (url) => {
    const result = await webhookTarget(url, false, publicLookup);
    expect(result.ok).toBe(false);
  });

  it("allows https to a public address, and http loopback only in demo mode", async () => {
    expect((await webhookTarget("https://example.com/hook", false, publicLookup)).ok).toBe(true);
    expect((await webhookTarget("http://127.0.0.1:9/hook", true, publicLookup)).ok).toBe(true);
    expect((await webhookTarget("http://localhost/hook", true, publicLookup)).ok).toBe(true);
    expect((await webhookTarget("https://10.0.0.1/hook", true, publicLookup)).ok).toBe(false);
    expect((await webhookTarget("https://169.254.169.254/", true, publicLookup)).ok).toBe(false);
  });

  it("refuses a public name that resolves to a private address", async () => {
    const result = await webhookTarget("https://example.com/hook", false, privateLookup);
    expect(result).toEqual({ ok: false, reason: "that address is not public" });
  });
});
