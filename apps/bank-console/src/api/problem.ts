import { z } from "zod";

/*
 * Turns what the bank node answers into words an officer can act on.
 *
 * The node speaks RFC 9457 problem details. A failure is explained by its HTTP status, which
 * every problem carries. Two statuses are the node refusing an action for a reason only it
 * knows: 409 (the claim cannot be released while the title is pledged, the pledge cannot be
 * enforced before its date) and 403 (the action needs an approver, the page is out of date).
 * For those the node's own sentence, its `detail`, is what the officer reads.
 */

export const ProblemSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  requestId: z.string().optional(),
});
export type Problem = z.infer<typeof ProblemSchema>;

/** Whether repeating the same request can help, and is safe to offer as a button. */
export type Retry = "safe" | "never";

type Entry = { message: string; retry: Retry };

const BY_STATUS: Record<number, Entry> = {
  400: { message: "The request was not valid. Check what you entered and try again.", retry: "never" },
  401: { message: "Your session has ended. Sign in again to continue.", retry: "never" },
  403: { message: "Your account does not allow this action.", retry: "never" },
  404: { message: "Your bank node has nothing at that address.", retry: "never" },
  409: { message: "This changed while you were working. Reload to see the latest state.", retry: "never" },
  429: { message: "Too many attempts. Wait a moment, then try again.", retry: "safe" },
};
const NOT_VALID = BY_STATUS[400]!;
const NODE_FAULT: Entry = {
  message: "Your bank node could not do that. Nothing was changed. Try again shortly.",
  retry: "safe",
};
const UNREACHABLE: Entry = {
  message: "Your bank node is not responding. Check that it is running, then try again.",
  retry: "safe",
};

export type Explained = {
  message: string;
  /** Extra detail from the node. Only ever present for 4xx responses. */
  detail?: string;
  retry: Retry;
  requestId?: string;
};

/** The statuses whose reason the node gives in words written for the officer. */
const REASON_FROM_NODE = new Set([403, 409]);

/** A sentence of the node's that fits on a screen: one line of plain text, not a page. */
const isSentence = (text: string | undefined): text is string =>
  text !== undefined && text.trim().length > 0 && text.length <= 300 && !/[\n\r<>]/.test(text);

export function explainProblem(problem: Problem, retryAfterSeconds?: number): Explained {
  const nodeFault = problem.status >= 500;
  const entry = BY_STATUS[problem.status] ?? (nodeFault ? NODE_FAULT : NOT_VALID);
  const message =
    problem.status === 429 && retryAfterSeconds !== undefined && retryAfterSeconds > 0
      ? `Too many attempts. Try again in ${retryAfterSeconds} ${retryAfterSeconds === 1 ? "second" : "seconds"}.`
      : REASON_FROM_NODE.has(problem.status) && isSentence(problem.detail)
        ? problem.detail.trim()
        : entry.message;
  return {
    message,
    retry: entry.retry,
    // What a 5xx says about itself is for the node's logs, not for the screen.
    ...(!nodeFault && problem.detail ? { detail: problem.detail } : {}),
    ...(problem.requestId ? { requestId: problem.requestId } : {}),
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

/** Thrown when no answer came back at all: the node is down, or the network is. */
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
