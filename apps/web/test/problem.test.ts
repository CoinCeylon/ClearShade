// @vitest-environment node
import { PROBLEM_TYPES } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import {
  ApiError,
  explainError,
  explainProblem,
  NetworkError,
  problemFromStatus,
  type Problem,
} from "@/lib/api/problem";

const typed = (slug: keyof typeof PROBLEM_TYPES, status: number, extra: Partial<Problem> = {}): Problem => ({
  type: PROBLEM_TYPES[slug],
  title: slug,
  status,
  ...extra,
});

describe("explainProblem", () => {
  // Every problem type the API can send, with whether a retry is offered.
  const cases = [
    ["validation-error", 400, /not valid/i, "never"],
    ["unauthenticated", 401, /sign in again/i, "never"],
    ["forbidden", 403, /role does not allow/i, "never"],
    ["csrf-failed", 403, /reload/i, "never"],
    ["not-found", 404, /could not find/i, "never"],
    ["conflict", 409, /changed while you were working/i, "never"],
    ["payload-too-large", 413, /too large/i, "never"],
    ["unsupported-media-type", 415, /file type/i, "never"],
    ["idempotency-key-required", 400, /nothing was sent/i, "never"],
    ["idempotency-key-reused", 422, /already sent/i, "never"],
    ["idempotency-request-in-progress", 409, /still being processed/i, "safe"],
    ["rate-limited", 429, /too many attempts/i, "safe"],
    ["dependency-unavailable", 503, /not responding/i, "safe"],
    ["internal-error", 500, /went wrong on our side/i, "safe"],
    ["documents-missing", 422, /documents are missing/i, "never"],
    ["carrier-not-in-registry", 403, /not in the consortium registry/i, "never"],
    ["sponsor-pool-exhausted", 503, /busy sending other transactions/i, "safe"],
    ["title-state", 422, /not in a state that allows this/i, "never"],
    ["script-evaluation-failed", 422, /rules on Cardano do not allow/i, "never"],
    ["transaction-not-signable", 409, /no longer waiting for a signature/i, "never"],
    ["transaction-expired", 409, /ran out of time/i, "never"],
    ["invalid-witness", 422, /does not belong to this transaction/i, "never"],
    ["bl-not-found", 404, /no title is recorded/i, "never"],
    ["insufficient-funds", 422, /does not hold enough/i, "never"],
    ["cancel-listing-first", 409, /cancel the listing first/i, "never"],
    ["not-yet-enforceable", 409, /before its date/i, "never"],
    ["not-pledged", 409, /not pledged/i, "never"],
  ] as const;

  it("covers every problem type in @clearshade/shared", () => {
    expect(cases.map(([slug]) => slug).sort()).toEqual(Object.keys(PROBLEM_TYPES).sort());
  });

  it.each(cases)("%s (%i) is explained in plain words", (slug, status, message, retry) => {
    const explained = explainProblem(typed(slug, status));
    expect(explained.message).toMatch(message);
    expect(explained.retry).toBe(retry);
  });

  it.each([
    [400, /not valid/i, "never"],
    [401, /sign in again/i, "never"],
    [403, /role does not allow/i, "never"],
    [404, /could not find/i, "never"],
    [409, /changed while you were working/i, "never"],
    [422, /could not be processed/i, "never"],
    [429, /too many attempts/i, "safe"],
    [500, /went wrong on our side/i, "safe"],
    [502, /went wrong on our side/i, "safe"],
    [503, /went wrong on our side/i, "safe"],
  ] as const)(
    "falls back by status %i when the response carried no problem document",
    (status, message, retry) => {
      const explained = explainProblem(problemFromStatus(status));
      expect(explained.message).toMatch(message);
      expect(explained.retry).toBe(retry);
    },
  );

  it("falls back by status for a problem type it has never seen", () => {
    const explained = explainProblem({ type: "urn:clearshade:problem:brand-new", title: "New", status: 409 });
    expect(explained.message).toMatch(/changed while you were working/i);
  });

  it("shows the API's detail and the field errors for a 422, with the request ID", () => {
    const explained = explainProblem(
      typed("validation-error", 422, {
        detail: "portOfLoading must be a UN/LOCODE",
        requestId: "req-4f2a9c1e",
        errors: [{ path: "portOfLoading", message: "Unknown port code" }],
      }),
    );
    expect(explained.detail).toBe("portOfLoading must be a UN/LOCODE");
    expect(explained.requestId).toBe("req-4f2a9c1e");
    expect(explained.fieldErrors).toEqual([{ path: "portOfLoading", message: "Unknown port code" }]);
  });

  it("never shows what a 500 says about itself, but keeps the request ID", () => {
    const leaky = typed("internal-error", 500, {
      detail: "TypeError: cannot read properties of undefined\n    at /srv/api/dist/routes/titles.js:41:17",
      requestId: "req-9b1d77aa",
      errors: [{ path: "stack", message: "at Object.<anonymous>" }],
    });
    const explained = explainProblem(leaky);
    expect(explained.detail).toBeUndefined();
    expect(explained.fieldErrors).toBeUndefined();
    expect(JSON.stringify(explained)).not.toMatch(/TypeError|titles\.js|anonymous/);
    expect(explained.requestId).toBe("req-9b1d77aa");
  });

  it("says how long to wait when the server sends Retry-After", () => {
    expect(explainProblem(typed("rate-limited", 429), 30).message).toBe(
      "Too many attempts, try again in 30 seconds.",
    );
    expect(explainProblem(typed("rate-limited", 429), 1).message).toBe(
      "Too many attempts, try again in 1 second.",
    );
  });
});

describe("explainError", () => {
  it("explains an API error from its problem", () => {
    const error = new ApiError(typed("forbidden", 403, { requestId: "req-00000001" }));
    expect(error.status).toBe(403);
    expect(explainError(error)).toMatchObject({
      message: expect.stringMatching(/role does not allow/i) as string,
      requestId: "req-00000001",
    });
  });

  it("explains an unreachable server and offers a retry", () => {
    expect(explainError(new NetworkError())).toMatchObject({
      message: expect.stringMatching(/cannot reach/i) as string,
      retry: "safe",
    });
  });

  it("does not show the text of an unexpected error", () => {
    const explained = explainError(new Error("secret internal detail"));
    expect(explained.message).not.toContain("secret internal detail");
    expect(explained.retry).toBe("never");
  });
});
