/*
 * Errors a route throws on purpose, as in the platform API (#13): the error handler
 * (problem-details.ts) turns each one into an RFC 9457 problem document; anything else thrown
 * becomes a 500 with no detail.
 *
 * `detail` is sent to the console. Never put a secret, a stack or an upstream error body in it.
 */
import { PROBLEM_TYPES, type ProblemDetails, type ProblemSlug } from "@clearshade/shared";

/** The status and title of each problem type. A title is the same for every occurrence of a type. */
export const PROBLEMS: Record<ProblemSlug, { status: number; title: string }> = {
  "validation-error": { status: 400, title: "The request is not valid" },
  unauthenticated: { status: 401, title: "Sign-in is required" },
  forbidden: { status: 403, title: "This action is not allowed" },
  "csrf-failed": { status: 403, title: "The CSRF token is missing or wrong" },
  "not-found": { status: 404, title: "Not found" },
  conflict: { status: 409, title: "The request conflicts with the current state" },
  "payload-too-large": { status: 413, title: "The request body is too large" },
  "unsupported-media-type": { status: 415, title: "The content type is not supported" },
  "idempotency-key-required": { status: 400, title: "An Idempotency-Key header is required" },
  "idempotency-key-reused": { status: 422, title: "The Idempotency-Key was used for another request" },
  // A platform problem type (#42). The bank node never raises it; the table covers every shared type.
  "documents-missing": { status: 422, title: "Documents are missing" },
  // Platform problem types (#32). The bank node never raises them; the table covers every shared type.
  "carrier-not-in-registry": { status: 403, title: "The carrier's key is not in the registry" },
  "title-state": { status: 422, title: "The title is not in a state that allows this" },
  "script-evaluation-failed": { status: 422, title: "The validator refused the transaction" },
  "sponsor-pool-exhausted": { status: 503, title: "No fee sponsor output is free" },
  "transaction-not-signable": { status: 409, title: "The transaction no longer takes witnesses" },
  "transaction-expired": { status: 409, title: "The transaction's validity window has passed" },
  "invalid-witness": { status: 422, title: "The witness is not valid for this transaction" },
  // A platform problem type (#43): what its B/L lookup answers. The bank node never raises it.
  "bl-not-found": { status: 404, title: "No title for this bill" },
  "insufficient-funds": { status: 422, title: "The wallet does not hold enough to pay" },
  "cancel-listing-first": { status: 409, title: "The title is listed: cancel the listing first" },
  "not-yet-enforceable": { status: 409, title: "The pledge cannot be enforced yet" },
  "not-pledged": { status: 409, title: "The title is not pledged" },
  "idempotency-request-in-progress": { status: 409, title: "The first request with this key is running" },
  "rate-limited": { status: 429, title: "Too many requests" },
  "dependency-unavailable": { status: 503, title: "A service the bank node depends on is not available" },
  "internal-error": { status: 500, title: "Internal error" },
};

export type FieldError = { path: string; message: string };

export type ProblemOptions = {
  detail?: string;
  /** Overrides the type's usual title. */
  title?: string;
  errors?: FieldError[];
  /** Response headers that belong to this problem, such as `retry-after`. */
  headers?: Record<string, string>;
  cause?: unknown;
};

/** An error with a problem type. The handler adds `instance` and `requestId` when it replies. */
export class ProblemError extends Error {
  readonly slug: ProblemSlug;
  readonly status: number;
  readonly title: string;
  readonly detail: string | undefined;
  readonly errors: FieldError[] | undefined;
  readonly headers: Record<string, string>;

  constructor(slug: ProblemSlug, options: ProblemOptions = {}) {
    const title = options.title ?? PROBLEMS[slug].title;
    super(title, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProblemError";
    this.slug = slug;
    this.status = PROBLEMS[slug].status;
    this.title = title;
    this.detail = options.detail;
    this.errors = options.errors;
    this.headers = options.headers ?? {};
  }

  toProblem(): ProblemDetails {
    return problemOf(this.slug, { title: this.title, detail: this.detail, errors: this.errors });
  }
}

/** A problem document for a type, without `instance` and `requestId`. */
export function problemOf(
  slug: ProblemSlug,
  fields: { title?: string | undefined; detail?: string | undefined; errors?: FieldError[] | undefined } = {},
): ProblemDetails {
  return {
    type: PROBLEM_TYPES[slug],
    title: fields.title ?? PROBLEMS[slug].title,
    status: PROBLEMS[slug].status,
    ...(fields.detail === undefined ? {} : { detail: fields.detail }),
    ...(fields.errors === undefined || fields.errors.length === 0 ? {} : { errors: fields.errors }),
  };
}

export const validationError = (errors: FieldError[], detail?: string) =>
  new ProblemError("validation-error", { errors, ...(detail === undefined ? {} : { detail }) });
export const unauthenticated = (detail?: string) => new ProblemError("unauthenticated", withDetail(detail));
export const forbidden = (detail?: string) => new ProblemError("forbidden", withDetail(detail));
export const notFound = (detail?: string) => new ProblemError("not-found", withDetail(detail));
export const conflict = (detail?: string) => new ProblemError("conflict", withDetail(detail));
export const rateLimited = (retryAfterSeconds: number) =>
  new ProblemError("rate-limited", { headers: { "retry-after": String(Math.ceil(retryAfterSeconds)) } });
export const dependencyUnavailable = (detail?: string, cause?: unknown) =>
  new ProblemError("dependency-unavailable", { ...withDetail(detail), cause });

function withDetail(detail: string | undefined): ProblemOptions {
  return detail === undefined ? {} : { detail };
}
