import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ASSERTION_CODES, registryErrorCode, WITNESS_CODES } from "../errors.js";
import { WITNESS_ERRORS } from "../witnesses.js";

const source = readFileSync(new URL("../../financing_registry.compact", import.meta.url), "utf8");

/** Every message of an `assert(..., "message")` in the contract source. */
function assertionMessages(compact: string): string[] {
  const withoutComments = compact.replace(/\/\/.*$/gm, "");
  const asserts = withoutComments.match(/\bassert\(/g)?.length ?? 0;
  const messages = [...withoutComments.matchAll(/,\s*"([^"]+)"\s*\)\s*;/g)].map((match) => match[1] ?? "");
  // One message per assert: a new assert written in another shape must not slip past this test.
  expect(messages).toHaveLength(asserts);
  return messages;
}

describe("registry error codes", () => {
  it("maps exactly the assertion messages in financing_registry.compact", () => {
    const inContract = [...new Set(assertionMessages(source))].sort();
    expect(inContract.length).toBeGreaterThan(0);
    expect(Object.keys(ASSERTION_CODES).sort()).toEqual(inContract);
  });

  it("gives every assertion its own code", () => {
    const codes = Object.values(ASSERTION_CODES);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of [...codes, ...Object.values(WITNESS_CODES)])
      expect(code).toMatch(/^[a-z]+(_[a-z]+)*$/);
  });

  it("maps every witness error", () => {
    expect(Object.keys(WITNESS_CODES).sort()).toEqual(Object.values(WITNESS_ERRORS).sort());
  });

  it("reads the code from an error as the runtime throws it", () => {
    expect(registryErrorCode(new Error("failed assert: Shipment already has an active claim"))).toBe(
      "already_financed",
    );
    expect(registryErrorCode("failed assert: Not the claim owner")).toBe("not_claim_owner");
    // Wrapped by a caller, with the assertion on a later line.
    expect(registryErrorCode(new Error("call failed\nCompactError: failed assert: Not a member"))).toBe(
      "not_a_member",
    );
    expect(registryErrorCode(new Error(WITNESS_ERRORS.notAMember))).toBe("not_a_member");
    expect(registryErrorCode(new Error(WITNESS_ERRORS.noClaimSecret))).toBe("claim_secret_missing");
  });

  it("gives no code to anything that is not one of the contract's refusals", () => {
    expect(registryErrorCode(new Error("fetch failed"))).toBeUndefined();
    expect(registryErrorCode(new Error("failed assert: something this contract never says"))).toBeUndefined();
    // The message alone, without the runtime's prefix, is not an assertion failure.
    expect(registryErrorCode(new Error("Not a member"))).toBeUndefined();
    // A message followed by more text is another message.
    expect(registryErrorCode(new Error("failed assert: Not a member of staff"))).toBeUndefined();
    expect(registryErrorCode(new Error("failed assert: toString"))).toBeUndefined();
    expect(registryErrorCode(undefined)).toBeUndefined();
    expect(registryErrorCode({ message: "failed assert: Not a member" })).toBeUndefined();
  });
});
