import { PROBLEM_TYPES, ProblemDetails, type ProblemSlug } from "@clearshade/shared";
import { z } from "zod";

/*
 * Turns the API's RFC 9457 problem details into words a trader can act on.
 *
 * The fields and the list of problem types come from `@clearshade/shared`, which the API uses too.
 * `BY_TYPE` below is keyed by that list, so a new problem type fails the type check here until it
 * has a message.
 */

/**
 * The shared fields, read leniently: RFC 9457 lets a server add members, and an extra one must not
 * cost the user the explanation.
 */
export const ProblemSchema = z.object(ProblemDetails.shape);
export type Problem = ProblemDetails;

const SLUG_BY_TYPE = new Map<string, ProblemSlug>(
  (Object.entries(PROBLEM_TYPES) as [ProblemSlug, string][]).map(([slug, type]) => [type, slug]),
);

/** Whether repeating the same request can help, and is safe to offer as a button. */
export type Retry = "safe" | "never";

type Entry = { message: string; retry: Retry };

const BY_TYPE: Record<ProblemSlug, Entry> = {
  "validation-error": {
    message: "Some of the details are not valid. Check the marked fields and try again.",
    retry: "never",
  },
  unauthenticated: { message: "Your session has ended. Sign in again to continue.", retry: "never" },
  forbidden: { message: "Your role does not allow this action.", retry: "never" },
  "csrf-failed": { message: "This page is out of date. Reload it and try again.", retry: "never" },
  "not-found": { message: "We could not find what you asked for. It may have been removed.", retry: "never" },
  conflict: {
    message: "This changed while you were working. Reload to see the latest state.",
    retry: "never",
  },
  "payload-too-large": { message: "That file is too large to upload.", retry: "never" },
  "unsupported-media-type": { message: "That file type is not accepted.", retry: "never" },
  "idempotency-key-required": {
    message: "The request was incomplete, so nothing was sent. Reload the page and try again.",
    retry: "never",
  },
  "idempotency-key-reused": {
    message: "This action was already sent with different details. Reload to see its result.",
    retry: "never",
  },
  "idempotency-request-in-progress": {
    message: "This action is still being processed. Wait a moment before trying again.",
    retry: "safe",
  },
  "rate-limited": { message: "Too many attempts. Wait a moment, then try again.", retry: "safe" },
  "dependency-unavailable": {
    message: "A network service we rely on is not responding. Nothing was changed. Try again shortly.",
    retry: "safe",
  },
  "internal-error": {
    message: "Something went wrong on our side. Nothing was changed. Try again shortly.",
    retry: "safe",
  },
  "documents-missing": {
    message: "Some of the four documents are missing. Upload them, then start the check again.",
    retry: "never",
  },
  // Answered to bank nodes only (GET /v1/bl-lookup). The table covers every shared type.
  "bl-not-found": { message: "No title is recorded for that bill of lading.", retry: "never" },
  "carrier-not-in-registry": {
    message:
      "Your carrier key is not in the consortium registry, so no title can be issued with it. Ask the consortium admin to add it.",
    retry: "never",
  },
  "sponsor-pool-exhausted": {
    message: "The platform is busy sending other transactions. Nothing was changed. Try again in a minute.",
    retry: "safe",
  },
  "title-state": {
    message: "The title is not in a state that allows this. Reload to see where it stands now.",
    retry: "never",
  },
  "script-evaluation-failed": {
    message: "The title's rules on Cardano do not allow this. Nothing was changed.",
    retry: "never",
  },
  "transaction-not-signable": {
    message: "This transaction is no longer waiting for a signature. Reload to see its state.",
    retry: "never",
  },
  "transaction-expired": {
    message: "This transaction ran out of time before it was signed. Start the action again.",
    retry: "never",
  },
  "invalid-witness": {
    message: "That signature does not belong to this transaction. Sign it again with the right wallet.",
    retry: "never",
  },
  "insufficient-funds": {
    message: "The wallet does not hold enough to pay for this. Add funds to it, then try again.",
    retry: "never",
  },
  "cancel-listing-first": {
    message: "The title is listed for sale. Cancel the listing first.",
    retry: "never",
  },
  "not-yet-enforceable": {
    message: "The pledge cannot be enforced before its date.",
    retry: "never",
  },
  "not-pledged": { message: "The title is not pledged.", retry: "never" },
};

const BY_STATUS: Record<number, Entry> = {
  400: { message: "The request was not valid. Check what you entered and try again.", retry: "never" },
  401: BY_TYPE.unauthenticated,
  403: BY_TYPE.forbidden,
  404: BY_TYPE["not-found"],
  409: BY_TYPE.conflict,
  422: {
    message: "The request could not be processed as sent. Check what you entered and try again.",
    retry: "never",
  },
  429: BY_TYPE["rate-limited"],
};

const SERVER_FAULT = BY_TYPE["internal-error"];
const UNREACHABLE: Entry = {
  message: "We cannot reach ClearShade right now. Check your connection, then try again.",
  retry: "safe",
};

export type Explained = {
  message: string;
  /** Extra detail from the API. Only ever present for 4xx responses. */
  detail?: string;
  retry: Retry;
  requestId?: string;
  fieldErrors?: { path: string; message: string }[];
};

/** The problem to assume when the server answered with an error but no problem document. */
export function problemFromStatus(status: number, requestId?: string): Problem {
  const slug = SLUG_BY_STATUS[status] ?? (status >= 500 ? "internal-error" : undefined);
  // Statuses with no matching slug keep the neutral type and are explained by status alone.
  const type = slug ? PROBLEM_TYPES[slug] : "about:blank";
  return { type, title: `HTTP ${status}`, status, ...(requestId ? { requestId } : {}) };
}

const SLUG_BY_STATUS: Record<number, ProblemSlug> = {
  401: "unauthenticated",
  403: "forbidden",
  404: "not-found",
  409: "conflict",
  413: "payload-too-large",
  415: "unsupported-media-type",
  429: "rate-limited",
};

export function explainProblem(problem: Problem, retryAfterSeconds?: number): Explained {
  const slug = SLUG_BY_TYPE.get(problem.type);
  const serverFault = problem.status >= 500;
  const entry =
    (slug ? BY_TYPE[slug] : undefined) ??
    BY_STATUS[problem.status] ??
    (serverFault ? SERVER_FAULT : BY_STATUS[400]!);

  let message = entry.message;
  if (problem.status === 429 && retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
    message = `Too many attempts, try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}.`;
  }
  return {
    message,
    retry: entry.retry,
    // What a 5xx says about itself is for the logs, not for the screen.
    ...(!serverFault && problem.detail ? { detail: problem.detail } : {}),
    ...(problem.requestId ? { requestId: problem.requestId } : {}),
    ...(!serverFault && problem.errors?.length ? { fieldErrors: problem.errors } : {}),
  };
}

export class ApiError extends Error {
  readonly problem: Problem;
  readonly retryAfterSeconds: number | undefined;

  constructor(problem: Problem, retryAfterSeconds?: number) {
    super(explainProblem(problem, retryAfterSeconds).message);
    this.name = "ApiError";
    this.problem = problem;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  get status(): number {
    return this.problem.status;
  }
}

/** Thrown when no answer came back at all: offline, DNS failure, CORS refusal, server down. */
export class NetworkError extends Error {
  constructor() {
    super(UNREACHABLE.message);
    this.name = "NetworkError";
  }
}

/** One place to turn anything a request can throw into a message for the screen. */
export function explainError(error: unknown): Explained {
  if (error instanceof ApiError) return explainProblem(error.problem, error.retryAfterSeconds);
  if (error instanceof NetworkError) return { ...UNREACHABLE };
  return { message: "Something unexpected happened. Reload the page and try again.", retry: "never" };
}
