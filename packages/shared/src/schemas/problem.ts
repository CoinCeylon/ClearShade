import { z } from "zod";

const slugs = [
  "validation-error",
  "unauthenticated",
  "forbidden",
  "csrf-failed",
  "not-found",
  "conflict",
  "payload-too-large",
  "unsupported-media-type",
  "idempotency-key-required",
  "idempotency-key-reused",
  "idempotency-request-in-progress",
  "rate-limited",
  "dependency-unavailable",
  "internal-error",
  "documents-missing",
  "carrier-not-in-registry",
  "title-state",
  "script-evaluation-failed",
  "sponsor-pool-exhausted",
  "transaction-not-signable",
  "transaction-expired",
  "invalid-witness",
  "bl-not-found",
  "insufficient-funds",
  "cancel-listing-first",
  "not-yet-enforceable",
  "not-pledged",
] as const;

export type ProblemSlug = (typeof slugs)[number];

/** Stable problem type URIs (RFC 9457). Never rename a slug once released; add new ones instead. */
export const PROBLEM_TYPES = Object.freeze(
  Object.fromEntries(slugs.map((s) => [s, `urn:clearshade:problem:${s}`])) as Record<ProblemSlug, string>,
);

/** RFC 9457 problem details, the body of every API error. */
export const ProblemDetails = z.strictObject({
  type: z.string().min(1),
  title: z.string().min(1),
  status: z.number().int().min(400).max(599),
  detail: z.string().optional(),
  instance: z.string().optional(),
  requestId: z.string().optional(),
  errors: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
});
export type ProblemDetails = z.infer<typeof ProblemDetails>;
