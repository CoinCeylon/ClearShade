/*
 * Assertion message -> stable error code, for callers that must decide on a refusal (#29).
 *
 * A circuit runs locally before it is proved, so a failed `assert` reaches the caller as an
 * error whose message is `failed assert: <message>`. Callers decide on the code, never on the
 * wording. The keys of ASSERTION_CODES must be exactly the assertion messages in
 * financing_registry.compact: `errors.test.ts` reads the contract source and fails on any
 * message that is missing here or no longer exists there.
 */
import { WITNESS_ERRORS } from "./witness-errors.js";

export const ASSERTION_CODES = {
  "Only the admin can do this": "not_admin",
  "Member list is full": "member_list_full",
  "Member index out of range": "member_index_out_of_range",
  "Path is not for this member": "member_path_mismatch",
  "Not a member": "not_a_member",
  "registered_at is in the future": "registered_at_in_future",
  "registered_at is stale": "registered_at_stale",
  "Shipment already has an active claim": "already_financed",
  "Expiry is not in the future": "expiry_not_in_future",
  "Expiry beyond lifetime cap": "expiry_beyond_cap",
  "No claim for this key": "no_claim",
  "Not the claim owner": "not_claim_owner",
  "Claim has expired": "claim_expired",
  "New expiry must be later": "expiry_not_later",
} as const;

/** What a witness throws before any proof exists, mapped to the same vocabulary. */
export const WITNESS_CODES = {
  [WITNESS_ERRORS.notAMember]: "not_a_member",
  [WITNESS_ERRORS.noMemberSecret]: "member_secret_missing",
  [WITNESS_ERRORS.noAdminSecret]: "admin_secret_missing",
  [WITNESS_ERRORS.noClaimSecret]: "claim_secret_missing",
} as const;

export type AssertionMessage = keyof typeof ASSERTION_CODES;
export type RegistryErrorCode =
  (typeof ASSERTION_CODES)[AssertionMessage] | (typeof WITNESS_CODES)[keyof typeof WITNESS_CODES];

const ASSERT_PREFIX = "failed assert: ";

/**
 * The code for an error thrown by a circuit call, or undefined when it is not one of the
 * contract's refusals (a network failure, a failed cast, a bug). An assertion is recognised
 * only as the runtime words it, `failed assert: <message>` at the end of a line, so text that
 * merely contains a message does not count.
 */
export function registryErrorCode(error: unknown): RegistryErrorCode | undefined {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  for (const line of text.split("\n")) {
    const at = line.indexOf(ASSERT_PREFIX);
    if (at !== -1) {
      const message = line.slice(at + ASSERT_PREFIX.length).trim();
      if (Object.hasOwn(ASSERTION_CODES, message)) return ASSERTION_CODES[message as AssertionMessage];
    }
    const whole = line.trim();
    if (Object.hasOwn(WITNESS_CODES, whole)) return WITNESS_CODES[whole as keyof typeof WITNESS_CODES];
  }
  return undefined;
}
