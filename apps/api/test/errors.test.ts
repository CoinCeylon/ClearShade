import { PROBLEM_TYPES, ProblemDetails, type ProblemSlug } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import {
  conflict,
  dependencyUnavailable,
  forbidden,
  notFound,
  ProblemError,
  problemOf,
  problemResponses,
  PROBLEMS,
  rateLimited,
  unauthenticated,
  validationError,
} from "../src/errors.js";

describe("ProblemError", () => {
  it("has a status and a title for every problem type the shared package defines", () => {
    expect(Object.keys(PROBLEMS).sort()).toEqual(Object.keys(PROBLEM_TYPES).sort());
    for (const slug of Object.keys(PROBLEMS) as ProblemSlug[]) {
      const problem = ProblemDetails.parse(new ProblemError(slug).toProblem());
      expect(problem.type).toBe(PROBLEM_TYPES[slug]);
      expect(problem.status).toBeGreaterThanOrEqual(400);
      expect(problem.title).not.toBe("");
    }
  });

  it("builds each helper with the right type and status", () => {
    const cases: [ProblemError, ProblemSlug, number][] = [
      [validationError([{ path: "name", message: "Required" }]), "validation-error", 400],
      [unauthenticated(), "unauthenticated", 401],
      [forbidden(), "forbidden", 403],
      [notFound(), "not-found", 404],
      [conflict(), "conflict", 409],
      [rateLimited(1), "rate-limited", 429],
      [dependencyUnavailable(), "dependency-unavailable", 503],
    ];
    for (const [error, slug, status] of cases) {
      expect(error.slug).toBe(slug);
      expect(error.status).toBe(status);
      expect(error.toProblem().status).toBe(status);
    }
  });

  it("carries detail and field errors, and leaves them out when there are none", () => {
    expect(validationError([{ path: "name", message: "Required" }], "Check the name.").toProblem()).toEqual({
      type: PROBLEM_TYPES["validation-error"],
      title: "The request is not valid",
      status: 400,
      detail: "Check the name.",
      errors: [{ path: "name", message: "Required" }],
    });
    expect(Object.keys(notFound().toProblem()).sort()).toEqual(["status", "title", "type"]);
    expect(problemOf("conflict", { errors: [] })).not.toHaveProperty("errors");
  });

  it("keeps the cause out of the problem document", () => {
    const cause = new Error("connection string and other internals");
    const error = dependencyUnavailable("Koios did not answer.", cause);
    expect(error.cause).toBe(cause);
    expect(JSON.stringify(error.toProblem())).not.toContain("internals");
  });

  it("rounds retry-after up to whole seconds", () => {
    expect(rateLimited(0.2).headers).toEqual({ "retry-after": "1" });
  });
});

describe("problemResponses", () => {
  it("lists the given statuses and always 500, each as the shared problem document", () => {
    const responses = problemResponses(400, 404);
    expect(Object.keys(responses).sort()).toEqual(["400", "404", "500"]);
    for (const response of Object.values(responses)) {
      expect(response.content["application/problem+json"].schema).toBe(ProblemDetails);
      expect(response.description).not.toBe("");
    }
    expect(Object.keys(problemResponses())).toEqual(["500"]);
  });
});
