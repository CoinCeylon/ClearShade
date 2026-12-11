import { describe, expect, it } from "vitest";

import { utf8 } from "../src/bytes.js";
import { signWebhook, verifyWebhook } from "../src/webhooks.js";

const SECRET = utf8("webhook-test-secret-32b-minimum!!");
const BODY = '{"type":"title.pledged","titleId":null}';
const T = 1_700_000_000;

describe("webhook signatures", () => {
  it("verifies the header it just made", () => {
    const header = signWebhook(SECRET, BODY, T);
    expect(header.startsWith(`t=${T},v1=`)).toBe(true);
    expect(verifyWebhook(SECRET, BODY, header, T)).toBe(true);
    expect(verifyWebhook(SECRET, BODY, header, T + 300)).toBe(true);
    expect(verifyWebhook(SECRET, BODY, header, T - 300)).toBe(true);
  });

  it("refuses a changed body, a late replay and a broken header", () => {
    const header = signWebhook(SECRET, BODY, T);
    expect(verifyWebhook(SECRET, `${BODY} `, header, T)).toBe(false);
    expect(verifyWebhook(SECRET, BODY, header, T + 301)).toBe(false);
    expect(verifyWebhook(SECRET, BODY, header, T - 301)).toBe(false);
    expect(verifyWebhook(SECRET, BODY, "nope", T)).toBe(false);
    expect(verifyWebhook(SECRET, BODY, `t=${T}`, T)).toBe(false);
    expect(verifyWebhook(SECRET, BODY, `t=soon,v1=${"ab".repeat(32)}`, T)).toBe(false);
    expect(verifyWebhook(utf8("other-secret-other-secret-other"), BODY, header, T)).toBe(false);
  });

  it("accepts either secret while one is being rotated", () => {
    const next = utf8("webhook-next-secret-32b-minimum!!");
    const header = signWebhook(next, BODY, T, SECRET);
    expect(header.match(/v1=/g)?.length).toBe(2);
    expect(verifyWebhook(SECRET, BODY, header, T)).toBe(true);
    expect(verifyWebhook(next, BODY, header, T)).toBe(true);
    expect(verifyWebhook(utf8("webhook-third-secret-32b-minimum!"), BODY, header, T)).toBe(false);
  });
});
