import { signWebhook } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { acceptWebhook, secretBytes, startWebhookReceiver } from "../src/webhook-receiver.js";

const NOW = new Date("2026-12-11T12:00:00.000Z");
const NOW_SEC = Math.floor(NOW.getTime() / 1000);

describe("the sample webhook receiver", () => {
  const secret = secretBytes(`whsec_${Buffer.alloc(32, 9).toString("base64url")}`);

  it("prints a signed event once and refuses a bad signature", () => {
    const seen = new Set<string>();
    const body = JSON.stringify({ type: "transaction.submitted" });
    const signature = signWebhook(secret, body, NOW_SEC);
    const first = acceptWebhook({
      secret,
      rawBody: body,
      signature,
      eventId: "evt-1",
      nowSec: NOW_SEC,
      seen,
    });
    const again = acceptWebhook({
      secret,
      rawBody: body,
      signature,
      eventId: "evt-1",
      nowSec: NOW_SEC,
      seen,
    });
    const forged = acceptWebhook({
      secret,
      rawBody: body,
      signature: signWebhook(secret, `${body} `, NOW_SEC),
      eventId: "evt-2",
      nowSec: NOW_SEC,
      seen,
    });
    expect(first).toEqual({ status: 200, duplicate: false });
    expect(again).toEqual({ status: 200, duplicate: true });
    expect(forged).toEqual({ status: 401 });
  });

  it("answers a signed delivery over HTTP and skips a repeat", async () => {
    const lines: string[] = [];
    const receiver = await startWebhookReceiver({
      secret,
      now: () => NOW,
      write: (line) => lines.push(line),
    });
    try {
      const body = JSON.stringify({ type: "title.issued" });
      const signature = signWebhook(secret, body, NOW_SEC);
      const send = () =>
        fetch(`http://127.0.0.1:${receiver.port}/`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "clearshade-event-id": "evt-9",
            "clearshade-signature": signature,
          },
          body,
        });
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      expect(lines).toEqual([body]);
    } finally {
      await receiver.close();
    }
  });
});
