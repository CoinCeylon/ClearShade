import { signWebhook, verifyWebhook } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { noDatabase } from "../helpers.js";
import { deliverDueWebhooks, postWebhook } from "../../src/webhooks/deliver.js";

describe("posting a webhook", () => {
  it("sends the signed body and does not follow a redirect", async () => {
    const secret = Buffer.alloc(32, 4);
    const body = JSON.stringify({ type: "transaction.submitted" });
    const t = 1_700_000_000;
    const signature = signWebhook(secret, body, t);
    let posted = "";
    const sent = await postWebhook("https://example.test/hook", body, "cursor", signature, (_url, init) => {
      posted = typeof init?.body === "string" ? init.body : "";
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("clearshade-signature")).toBe(signature);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    expect(sent).toEqual({ ok: true, status: 204, error: "ok" });
    expect(verifyWebhook(secret, posted, signature, t)).toBe(true);

    const redirected = await postWebhook("https://example.test/hook", body, "cursor", signature, () =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://example.test/elsewhere" } }),
      ),
    );
    expect(redirected).toEqual({ ok: false, status: 302, error: "http-302" });
  });

  it("does nothing when no master key is set", async () => {
    const report = await deliverDueWebhooks({
      db: noDatabase(),
      masterKey: undefined,
      log: { warn() {} },
    });
    expect(report).toEqual({ delivered: 0, failed: 0, dead: 0 });
  });
});
