/*
 * A refusal: custody will not record this intent or sign this transaction. `code` says which rule
 * failed; it is safe to log, to audit and to show. A refusal is never retried with different
 * wording: the request itself must change.
 */
import type { PolicyRefusal } from "./policy.js";

export type IntentRefusal =
  | "intent-not-found"
  | "intent-expired"
  | "intent-revoked"
  | "intent-consumed-other-body"
  | "wrong-key-for-intent"
  | "key-unavailable"
  | "approver-not-a-member"
  | "no-custody-key"
  | "title-not-found"
  | "title-not-at-title-address"
  | "title-datum-invalid"
  | "not-the-holder"
  | "not-the-carrier"
  | "wrong-title-status"
  | "invalid-request"
  | "financing-request-not-open"
  | "financing-request-other-bank"
  | "financing-request-other-title"
  | "financing-request-other-exporter"
  | "report-hash-mismatch"
  | "lender-is-holder-or-custody-key"
  | "enforceable-after-invalid";

export type RefusalCode = PolicyRefusal | IntentRefusal;

export class CustodyRefusal extends Error {
  override name = "CustodyRefusal";
  constructor(readonly code: RefusalCode) {
    super(`custody refused: ${code}`);
  }
}
