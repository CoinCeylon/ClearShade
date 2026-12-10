import { connect } from "node:net";

import { PROBLEM_TYPES, ProblemDetails } from "@clearshade/shared";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import type { App } from "../src/app.js";
import { conflict, notFound, problemResponses, rateLimited } from "../src/errors.js";
import { problemFor } from "../src/plugins/problem-details.js";
import { expectProblem, testApp, type TestApp } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const SECRET_DETAIL = "boom: internal detail that must stay inside";

/** The app with a few test-only routes, one for each way a request can fail. */
async function appWithRoutes(): Promise<TestApp> {
  const built = await testApp();
  app = built.app;
  const routes = app.withTypeProvider<ZodTypeProvider>();

  routes.post(
    "/test/consignments",
    {
      schema: {
        body: z.strictObject({
          consignee: z.strictObject({ name: z.string().min(1) }),
          containers: z.array(z.string().regex(/^[A-Z]{4}\d{7}$/)).min(1),
        }),
        response: { 200: z.strictObject({ ok: z.literal(true) }), ...problemResponses(400) },
      },
    },
    () => ({ ok: true as const }),
  );
  routes.get("/test/throws", () => {
    throw new Error(SECRET_DETAIL);
  });
  routes.get("/test/upstream-404", () => {
    // What an HTTP client library throws when an upstream says 404. It is not our 404.
    throw Object.assign(new Error("upstream said not found"), { statusCode: 404, code: "ERR_UPSTREAM" });
  });
  routes.get("/test/not-found", () => {
    throw notFound("No title has this ID.");
  });
  routes.get("/test/conflict", () => {
    throw conflict();
  });
  routes.get("/test/rate-limited", () => {
    throw rateLimited(12.2);
  });
  routes.get(
    "/test/wrong-response",
    { schema: { response: { 200: z.strictObject({ count: z.number() }) } } },
    // The handler breaks its own response schema.
    () => ({ count: "three" }) as unknown as { count: number },
  );
  return built;
}

describe("problem details", () => {
  it("unknown_route_returns_problem_404", async () => {
    await appWithRoutes();
    for (const [method, url] of [
      ["GET", "/nope"],
      ["GET", "/v1/nope?bl=DEMO123"],
      ["POST", "/healthz"],
      ["DELETE", "/v1/ping"],
    ] as const) {
      const problem = expectProblem(await app!.inject({ method, url }), 404, "not-found");
      // The path only: a query can hold a bill number.
      expect(problem.instance).toBe(url.split("?")[0]);
    }
  });

  it("validation_error_returns_problem_400_with_paths", async () => {
    await appWithRoutes();

    const body = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      payload: { consignee: { name: "" }, containers: ["CSQU3054383", "not-a-container"] },
    });
    const bodyProblem = expectProblem(body, 400, "validation-error");
    expect(bodyProblem.errors?.map((entry) => entry.path)).toEqual(["consignee.name", "containers.1"]);
    for (const entry of bodyProblem.errors ?? []) expect(entry.message).not.toBe("");

    const query = await app!.inject({ method: "GET", url: "/v1/ping?echo=not%20allowed!" });
    expect(expectProblem(query, 400, "validation-error").errors).toEqual([
      { path: "querystring.echo", message: "1 to 32 letters, digits or hyphens" },
    ]);

    // A member the schema does not know is refused, and reported against the whole object.
    const extra = await app!.inject({ method: "GET", url: "/v1/ping?debug=1" });
    expect(expectProblem(extra, 400, "validation-error").errors?.map((entry) => entry.path)).toEqual([
      "querystring",
    ]);

    const missing = await app!.inject({ method: "POST", url: "/test/consignments", payload: {} });
    expect(
      expectProblem(missing, 400, "validation-error")
        .errors?.map((entry) => entry.path)
        .sort(),
    ).toEqual(["consignee", "containers"]);
  });

  it("malformed_json_returns_problem_400", async () => {
    await appWithRoutes();
    const malformed = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      headers: { "content-type": "application/json" },
      payload: '{"consignee": {"name": "Demo Imports"',
    });
    const problem = expectProblem(malformed, 400, "validation-error");
    expect(problem.detail).toBe("The request body is not valid JSON.");
    // What was sent is not echoed back.
    expect(malformed.body).not.toContain("Demo Imports");

    const empty = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      headers: { "content-type": "application/json" },
    });
    expectProblem(empty, 400, "validation-error");
  });

  it("body_over_limit_returns_413", async () => {
    await appWithRoutes();
    const twoMebibytes = JSON.stringify({ filler: "x".repeat(2 * 1024 * 1024) });
    const response = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      headers: { "content-type": "application/json" },
      payload: twoMebibytes,
    });
    expectProblem(response, 413, "payload-too-large");

    // Just under 1 MiB is read (and then refused by the schema, not by its size).
    const underLimit = JSON.stringify({ filler: "x".repeat(1024 * 1024 - 100) });
    const accepted = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      headers: { "content-type": "application/json" },
      payload: underLimit,
    });
    expectProblem(accepted, 400, "validation-error");
  });

  it("an unsupported content type returns problem 415", async () => {
    await appWithRoutes();
    const response = await app!.inject({
      method: "POST",
      url: "/test/consignments",
      headers: { "content-type": "application/xml" },
      payload: "<consignment/>",
    });
    expectProblem(response, 415, "unsupported-media-type");
    expect(response.body).not.toContain("xml");
  });

  it("internal_error_hides_stack", async () => {
    const { logs } = await appWithRoutes();
    for (const url of ["/test/throws", "/test/wrong-response"]) {
      const response = await app!.inject({ method: "GET", url });
      const problem = expectProblem(response, 500, "internal-error");
      expect(problem.detail).toBe(
        "The API failed to handle the request. Quote the request ID when reporting it.",
      );
      expect(response.body, url).not.toContain("boom");
      expect(response.body, url).not.toMatch(/\bat \S+ \(|\.ts:\d+|node_modules|three/);
      expect(Object.keys(problem).sort()).toEqual([
        "detail",
        "instance",
        "requestId",
        "status",
        "title",
        "type",
      ]);
    }
    // The stack is in the log, on a line that carries the request ID.
    const failed = logs
      .records()
      .find(
        (line) => line.msg === "request failed" && JSON.stringify(line.err ?? "").includes(SECRET_DETAIL),
      );
    expect(failed?.level).toBe(50);
    expect(failed?.requestId).toBeTruthy();
    expect((failed?.err as { stack: string }).stack).toContain("problems.test.ts");
  });

  it("treats anything thrown that is not an error as an internal error", () => {
    for (const thrown of ["just a string", undefined, null, 42, { statusCode: 400 }, { code: "FST_FAKE" }]) {
      const { problem, headers } = problemFor(thrown);
      expect(problem.status).toBe(500);
      expect(problem.type).toBe(PROBLEM_TYPES["internal-error"]);
      expect(headers).toEqual({});
    }
  });

  it("uses about:blank for a Fastify 4xx with no problem type of its own", () => {
    const { problem } = problemFor({ code: "FST_ERR_SOMETHING", statusCode: 414 });
    expect(ProblemDetails.parse(problem)).toEqual({
      type: "about:blank",
      title: "URI Too Long",
      status: 414,
    });
    // A Fastify error with a 5xx status is still an internal error, with no detail of its own.
    expect(problemFor({ code: "FST_ERR_SOMETHING", statusCode: 502 }).problem.status).toBe(500);
  });

  it("does not take a status from an error Fastify did not raise", async () => {
    await appWithRoutes();
    const response = await app!.inject({ method: "GET", url: "/test/upstream-404" });
    expectProblem(response, 500, "internal-error");
    expect(response.body).not.toContain("upstream said");
  });

  it("sends a ProblemError as thrown, with its headers", async () => {
    const { logs } = await appWithRoutes();

    const missing = expectProblem(
      await app!.inject({ method: "GET", url: "/test/not-found" }),
      404,
      "not-found",
    );
    expect(missing.detail).toBe("No title has this ID.");
    expect(missing.instance).toBe("/test/not-found");

    const clash = expectProblem(await app!.inject({ method: "GET", url: "/test/conflict" }), 409, "conflict");
    expect(clash.detail).toBeUndefined();

    const limited = await app!.inject({ method: "GET", url: "/test/rate-limited" });
    expectProblem(limited, 429, "rate-limited");
    expect(limited.headers["retry-after"]).toBe("13");

    // A refusal is not a failure: nothing is logged as an error.
    expect(logs.records().filter((line) => Number(line.level) >= 50)).toEqual([]);
  });

  it("never lets a problem be cached", async () => {
    await appWithRoutes();
    const response = await app!.inject({ method: "GET", url: "/nope" });
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("answers a URL that cannot be decoded with problem 400", async () => {
    await appWithRoutes();
    const response = await app!.inject({ method: "GET", url: "/v1/%E0%A4%A" });
    const problem = expectProblem(response, 400, "validation-error");
    expect(problem.detail).toBe("The request address is not a valid URL.");
  });

  it("answers bytes that are not HTTP with problem 400 and a request ID", async () => {
    await appWithRoutes();
    await app!.listen({ host: "127.0.0.1", port: 0 });
    const address = app!.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");

    const answer = await new Promise<string>((resolve, reject) => {
      let received = "";
      const socket = connect(address.port, "127.0.0.1", () => {
        socket.write("GET / HTTP/1.1\r\nthis is not a header\r\n\r\n");
      });
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => (received += chunk));
      socket.on("end", () => resolve(received));
      socket.on("error", reject);
    });

    const [head = "", body = ""] = answer.split("\r\n\r\n");
    expect(head).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(head).toContain("content-type: application/problem+json; charset=utf-8");
    const problem = ProblemDetails.parse(JSON.parse(body));
    expect(problem.type).toBe(PROBLEM_TYPES["validation-error"]);
    expect(problem.status).toBe(400);
    expect(head).toContain(`x-request-id: ${problem.requestId}`);
    expect(body).not.toContain("this is not a header");
  });
});
