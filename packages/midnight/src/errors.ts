import { registryErrorCode, toHex, type RegistryErrorCode } from "@clearshade/financing-registry/public";

/*
 * Typed errors and the retry rule (#29, step 8).
 *
 * Every failure of a registry call leaves this package as a MidnightError. A caller decides on
 * the class (or on `code`), never on the wording. An error keeps a short summary of what caused
 * it (name, code and message of each link), never the causing object itself: Midnight.js errors
 * can carry the private state of the failed call.
 */

/** The link of a cause chain, reduced to text. */
export type CauseSummary = { name: string; code?: string; message: string };

export type MidnightErrorCode =
  | RegistryErrorCode
  | "stale_membership_root"
  | "rejected_on_chain"
  | "proof_server_unavailable"
  | "network_error"
  | "outcome_unknown"
  | "midnight_failure";

export class MidnightError extends Error {
  readonly code: MidnightErrorCode;
  /** What caused it, outermost first, as text. */
  readonly causes: readonly CauseSummary[];

  constructor(code: MidnightErrorCode, message: string, causes: readonly CauseSummary[] = []) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.causes = causes;
  }
}

/* The contract refused: decided by the circuit on the caller's machine, before any proof. */

/** A refusal by the contract or by a witness. `code` says which. Never retried. */
export class RegistryRefusal extends MidnightError {
  declare readonly code: RegistryErrorCode;
}
/** "Shipment already has an active claim". */
export class ClaimExists extends RegistryRefusal {
  /**
   * True when the live claim was registered with the claim secret of this very call, so it is
   * the caller's own (an earlier attempt whose outcome was not seen). Undefined when the claim
   * could not be read back.
   */
  ownedByCaller: boolean | undefined = undefined;
}
export class NotAMember extends RegistryRefusal {}
export class NotClaimOwner extends RegistryRefusal {}
export class ClaimNotFound extends RegistryRefusal {}
export class ExpiryBeyondCap extends RegistryRefusal {}
/**
 * `renewClaim` on a claim whose expiry has passed. The key is free: the owner did not renew in
 * time, and another member may hold the key by the time the owner looks again.
 */
export class ClaimExpired extends RegistryRefusal {}
/** `registered_at` is more than an hour behind the block time. The caller may recompute it once. */
export class StaleRegisteredAt extends RegistryRefusal {}

const REFUSALS: Partial<Record<RegistryErrorCode, typeof RegistryRefusal>> = {
  already_financed: ClaimExists,
  not_a_member: NotAMember,
  member_path_mismatch: NotAMember,
  not_claim_owner: NotClaimOwner,
  no_claim: ClaimNotFound,
  expiry_beyond_cap: ExpiryBeyondCap,
  registered_at_stale: StaleRegisteredAt,
  claim_expired: ClaimExpired,
};

const REFUSAL_TEXT: Record<RegistryErrorCode, string> = {
  not_admin: "the caller is not the registry admin",
  member_list_full: "the member list is full",
  member_index_out_of_range: "the member index is outside the member tree",
  member_path_mismatch: "the membership path is not for this member",
  not_a_member: "the caller is not a member of the registry",
  registered_at_in_future: "registered_at is ahead of the block time",
  registered_at_stale: "registered_at is more than an hour behind the block time",
  already_financed: "the shipment already has an active claim",
  expiry_not_in_future: "the expiry is not in the future",
  expiry_beyond_cap: "the expiry is beyond the lifetime cap",
  no_claim: "there is no claim for this key",
  not_claim_owner: "the caller does not hold the claim secret of this claim",
  claim_expired: "the claim has expired and cannot be renewed",
  expiry_not_later: "the new expiry is not later than the current one",
  member_secret_missing: "no member secret was given for this call",
  admin_secret_missing: "no admin secret was given for this call",
  claim_secret_missing: "no claim secret was given for this key",
};

/* The transaction, the proof server, the network. */

/**
 * The transaction passed on this machine and was then refused on chain: the ledger changed in
 * between. Retried against fresh state, at most three attempts.
 */
export class RejectedOnChain extends MidnightError {}
/**
 * `registerClaim` was refused on chain after passing here, because the member tree's root
 * changed in between (a member was added or removed). Retried with a fresh path.
 */
export class StaleMembershipRoot extends RejectedOnChain {}

/** No answer from the proof server (connection refused, timeout, HTTP 5xx). Retried with backoff. */
export class ProofServerUnavailable extends MidnightError {}

/**
 * The node or the indexer failed. `submitted` says whether the transaction had already been
 * handed to the node: if not, the call is retried with backoff; if so, its outcome is unknown,
 * nothing is retried, and the caller reads the ledger to see whether it landed.
 */
export class MidnightNetworkError extends MidnightError {
  readonly submitted: boolean;
  constructor(message: string, submitted: boolean, causes: readonly CauseSummary[] = []) {
    super(submitted ? "outcome_unknown" : "network_error", message, causes);
    this.submitted = submitted;
  }
}

/* From any failure to a MidnightError. */

type Link = {
  name?: unknown;
  code?: unknown;
  category?: unknown;
  message?: unknown;
  cause?: unknown;
  errors?: unknown;
};

/** The failure and everything on its `cause` chain and in its `errors` lists, at most 24 links. */
function links(failure: unknown): Link[] {
  const found: Link[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [failure];
  while (queue.length > 0 && found.length < 24) {
    const next = queue.shift();
    if (typeof next === "string") {
      found.push({ message: next });
      continue;
    }
    if (next === null || typeof next !== "object" || seen.has(next)) continue;
    seen.add(next);
    const link = next as Link;
    found.push(link);
    queue.push(link.cause);
    if (Array.isArray(link.errors)) queue.push(...(link.errors as unknown[]));
  }
  return found;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Every secret given, as it could appear in a message: hex in either case. */
function scrubber(secrets: readonly Uint8Array[]): (message: string) => string {
  const needles = secrets.flatMap((secret) => {
    const hex = toHex(secret);
    return hex.length === 0 ? [] : [hex, hex.toUpperCase()];
  });
  return (message) => needles.reduce((scrubbed, needle) => scrubbed.replaceAll(needle, "[secret]"), message);
}

const CONNECTION_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const TIMEOUT_NAMES = new Set(["TimeoutError", "AbortError"]);

export type FailureContext = {
  /** The circuit that was called, for the wording and for the on-chain rejection class. */
  circuit?: string;
  /** True once the transaction was handed to the node. */
  submitted?: boolean;
  /** The secrets in play: scrubbed from every message kept. */
  secrets?: readonly Uint8Array[];
};

/**
 * Any failure of a registry call as a MidnightError.
 *
 * In this order: an error that already is one; a refusal by the contract or a witness, found
 * anywhere on the cause chain (`failed assert: <message>`); a Midnight.js error, by its `code`
 * and `category` (read as plain fields, so a second copy of a Midnight.js package does not
 * matter); a connection failure or timeout. Anything else is a `midnight_failure`.
 */
export function toMidnightError(failure: unknown, context: FailureContext = {}): MidnightError {
  if (failure instanceof MidnightError) return failure;
  const chain = links(failure);
  const scrub = scrubber(context.secrets ?? []);
  const causes: CauseSummary[] = chain.slice(0, 8).map((link) => ({
    name: text(link.name) || "Error",
    ...(typeof link.code === "string" ? { code: link.code } : {}),
    message: scrub(text(link.message)).slice(0, 500),
  }));
  const during = context.circuit ? `${context.circuit}: ` : "";
  const submitted = context.submitted === true;

  for (const link of chain) {
    const code = registryErrorCode(text(link.message));
    if (code === undefined) continue;
    const Refusal = REFUSALS[code] ?? RegistryRefusal;
    return new Refusal(code, `${during}${REFUSAL_TEXT[code]}`, causes);
  }

  for (const link of chain) {
    const code = text(link.code);
    if (!code.startsWith("MIDNIGHT_JS_")) continue;
    if (code === "MIDNIGHT_JS_C_TX_FAILED") {
      const Rejected = context.circuit === "registerClaim" ? StaleMembershipRoot : RejectedOnChain;
      return new Rejected(
        Rejected === StaleMembershipRoot ? "stale_membership_root" : "rejected_on_chain",
        `${during}the transaction passed here and was refused on chain: the ledger changed in between`,
        causes,
      );
    }
    if (code === "MIDNIGHT_JS_PR_PROOF_SERVER_UNAVAILABLE")
      return new ProofServerUnavailable(
        "proof_server_unavailable",
        `${during}the proof server did not answer`,
        causes,
      );
    if (link.category === "TRANSIENT")
      return new MidnightNetworkError(
        `${during}the Midnight node or indexer failed (${code})`,
        submitted,
        causes,
      );
    if (link.category === "UNCERTAIN")
      return new MidnightNetworkError(
        `${during}the transaction was sent and its outcome is not known (${code})`,
        true,
        causes,
      );
    return new MidnightError("midnight_failure", `${during}Midnight.js failed (${code})`, causes);
  }

  if (chain.some((link) => CONNECTION_CODES.has(text(link.code)) || TIMEOUT_NAMES.has(text(link.name))))
    return new MidnightNetworkError(
      `${during}no answer from the Midnight node or indexer`,
      submitted,
      causes,
    );

  return new MidnightError("midnight_failure", `${during}the call failed`, causes);
}

/* Retry. */

export type RetryOptions = {
  /** Waits between attempts. Injected in tests. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** Told about every retry, with the error that caused it. Must not be given secrets: it is not. */
  onRetry?: (error: MidnightError, attempt: number, delayMs: number) => void;
};

/** Attempts in all, the first one included. */
export const BACKOFF_ATTEMPTS = 5;
export const ON_CHAIN_ATTEMPTS = 3;
const BACKOFF_FIRST_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;

/** 1 s, 2 s, 4 s, 8 s, ... capped at 30 s. `failures` is the number of failed attempts so far. */
export const backoffDelay = (failures: number) =>
  Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, failures - 1), BACKOFF_CAP_MS);

const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Runs `attempt` until it succeeds or fails for good. `attempt` must throw MidnightErrors
 * (see `toMidnightError`).
 *
 * - ProofServerUnavailable, and a MidnightNetworkError from before the transaction was sent:
 *   exponential backoff, five attempts in all.
 * - RejectedOnChain (StaleMembershipRoot included): again at once, against fresh state, three
 *   attempts in all.
 * - Everything else, a refusal by the contract and an unknown outcome included: thrown at once.
 */
export async function withRetry<T>(attempt: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  let backoffFailures = 0;
  let onChainFailures = 0;
  for (;;) {
    try {
      return await attempt();
    } catch (failure) {
      const error = toMidnightError(failure);
      let delayMs: number;
      if (error instanceof RejectedOnChain) {
        onChainFailures += 1;
        if (onChainFailures >= ON_CHAIN_ATTEMPTS) throw error;
        delayMs = 0;
      } else if (
        error instanceof ProofServerUnavailable ||
        (error instanceof MidnightNetworkError && !error.submitted)
      ) {
        backoffFailures += 1;
        if (backoffFailures >= BACKOFF_ATTEMPTS) throw error;
        delayMs = backoffDelay(backoffFailures);
      } else {
        throw error;
      }
      options.onRetry?.(error, backoffFailures + onChainFailures, delayMs);
      if (delayMs > 0) await sleep(delayMs);
    }
  }
}
