import { describe, expect, it } from "vitest";

import { assertSafeDetails } from "../../src/auth/audit.js";

describe("audit details", () => {
  it("accepts names, IDs, reasons and scopes", () => {
    expect(() =>
      assertSafeDetails({
        name: "booking-system",
        role: "carrier",
        scopes: ["title:issue", "events:read"],
        organisationId: "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c",
        permission: "api-key:manage-own",
        reason: "role",
        route: "/v1/api-keys",
        emailDomain: "demo.clearshade.test",
        count: 3,
        final: true,
        nothing: null,
      }),
    ).not.toThrow();
  });

  it("refuses a detail whose name says it is a secret, a bill number or an amount", () => {
    for (const name of [
      "password",
      "newPassword",
      "passphrase",
      "token",
      "sessionToken",
      "csrfToken",
      "cookie",
      "authorization",
      "apiKey",
      "api_key",
      "key",
      "secret",
      "privateKey",
      "seed",
      "mnemonic",
      "pepper",
      "blSalt",
      "nonce",
      "blNumber",
      "bl_number",
      "amount",
      "loanAmount",
    ])
      expect(() => assertSafeDetails({ [name]: "x" }), name).toThrow(
        `audit details must not include "${name}"`,
      );
  });

  it("refuses a value that looks like an API key or a password hash, under any name", () => {
    const key = ["cs", "test", "A".repeat(43)].join("_");
    expect(() => assertSafeDetails({ note: `made ${key}` })).toThrow(
      'audit detail "note" looks like a secret',
    );
    expect(() => assertSafeDetails({ scopes: ["title:issue", key] })).toThrow(/looks like a secret/);
    expect(() => assertSafeDetails({ note: key.replace("test", "live") })).toThrow(/looks like a secret/);
    expect(() => assertSafeDetails({ hash: "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA" })).toThrow(
      /looks like a secret/,
    );
    // The 12-character prefix shown in lists is not a key.
    expect(() => assertSafeDetails({ prefix: "cs_test_AAAA" })).not.toThrow();
  });
});
