import { describe, expect, it, vi } from "vitest";

import { api, isOwnApiPath, NotOwnNodeError, post, setCsrfToken } from "../src/api/client";
import { ApiError, explainError, NetworkError } from "../src/api/problem";
import { SESSION_KEY } from "../src/api/session";
import { makeQueryClient } from "../src/providers";

import { json, problem, stubNode } from "./helpers";

describe("isOwnApiPath", () => {
  it.each(["/api/config", "/api/me", "/api/financing-requests?status=open", "/api/loans/8f2c-11"])(
    "accepts %s",
    (path) => expect(isOwnApiPath(path)).toBe(true),
  );

  it.each([
    ["an absolute address", "http://127.0.0.1:4000/v1/titles"],
    ["an https address", "https://platform.example/api/config"],
    ["a protocol-relative address", "//platform.example/api/config"],
    ["a path that is not the API", "/v1/titles"],
    ["a path that only starts like the API", "/apiary"],
    ["a relative path", "api/config"],
    ["a path that climbs out of the API", "/api/../v1/titles"],
    ["an encoded host switch", "/api//platform.example"],
    ["a backslash", "/api\\..\\v1"],
    ["a scheme with no slashes", "javascript:alert(1)"],
    ["nothing", ""],
    ["white space", "/api/ config"],
  ])("refuses %s", (_, path) => expect(isOwnApiPath(path)).toBe(false));
});

describe("api", () => {
  it("asks its own node with a relative address and the same-origin cookie only", async () => {
    const { calls } = stubNode({ "GET /api/config": json(200, { ok: true }) });

    await expect(api("/api/config")).resolves.toEqual({ ok: true });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/config");
    expect(calls[0]!.init?.credentials).toBe("same-origin");
    // A redirect could lead to another host; the console does not follow one.
    expect(calls[0]!.init?.redirect).toBe("error");
  });

  it.each(["http://127.0.0.1:4000/v1/titles", "//platform.example/api/x", "/v1/titles", "/api/../v1/titles"])(
    "throws for %s without making a request",
    async (path) => {
      const fetchStub = vi.fn();
      vi.stubGlobal("fetch", fetchStub);

      await expect(api(path)).rejects.toBeInstanceOf(NotOwnNodeError);
      await expect(post(path, {})).rejects.toBeInstanceOf(NotOwnNodeError);
      expect(fetchStub).not.toHaveBeenCalled();
    },
  );

  it("sends the CSRF token and a JSON body on a write, and no token on a read", async () => {
    const { calls } = stubNode({
      "GET /api/loans": json(200, []),
      "POST /api/auth/sign-out": new Response(null, { status: 204 }),
    });
    setCsrfToken("token-1");

    await api("/api/loans");
    await expect(
      post("/api/auth/sign-out", { why: "test" }, { idempotencyKey: "key-1" }),
    ).resolves.toBeUndefined();

    const read = new Headers(calls[0]!.init?.headers);
    const write = new Headers(calls[1]!.init?.headers);
    expect(read.get("x-csrf-token")).toBeNull();
    expect(write.get("x-csrf-token")).toBe("token-1");
    expect(write.get("content-type")).toBe("application/json");
    expect(write.get("idempotency-key")).toBe("key-1");
    expect(calls[1]!.init?.body).toBe('{"why":"test"}');
  });

  it("turns a problem document into an error with the node's status", async () => {
    stubNode({
      "GET /api/loans": json(
        409,
        {
          type: "about:blank",
          title: "Conflict",
          status: 200,
          detail: "The loan changed.",
          requestId: "req-7",
        },
        { "x-request-id": "req-header" },
      ),
    });

    const error = await api("/api/loans").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    // The status of the answer wins over what the document claims.
    expect((error as ApiError).status).toBe(409);
    // A 409 is the node refusing for a reason it gives: the officer reads the node's sentence.
    expect(explainError(error)).toEqual({
      message: "The loan changed.",
      detail: "The loan changed.",
      retry: "never",
      requestId: "req-7",
    });
  });

  it("reads the node's reason for a 403 and a 409, and its own words for everything else", () => {
    const explain = (status: number, detail?: string) =>
      explainError(new ApiError({ type: "about:blank", title: "x", status, ...(detail ? { detail } : {}) }))
        .message;
    expect(explain(403, "This action needs an approver.")).toBe("This action needs an approver.");
    expect(explain(409, "The title is still pledged to this loan.")).toBe(
      "The title is still pledged to this loan.",
    );
    // No reason given: the console's own sentence for the status.
    expect(explain(403)).toBe("Your account does not allow this action.");
    expect(explain(409)).toBe("This changed while you were working. Reload to see the latest state.");
    // Other statuses keep the console's words, whatever the node adds.
    expect(explain(400, "body/amount: Invalid input")).toBe(
      "The request was not valid. Check what you entered and try again.",
    );
    expect(explain(401, "No session")).toBe("Your session has ended. Sign in again to continue.");
    expect(explain(404, "No claim has this ID.")).toBe("Your bank node has nothing at that address.");
    expect(explain(503, "The registry cannot be read.")).toBe(
      "Your bank node could not do that. Nothing was changed. Try again shortly.",
    );
    // What is not one plain sentence is not shown: a page of text, markup, several lines.
    for (const odd of ["x".repeat(301), "<b>bold</b>", "one\ntwo", "   "])
      expect(explain(409, odd)).toBe("This changed while you were working. Reload to see the latest state.");
  });

  it("still reports the failure when the answer is not a problem document", async () => {
    stubNode({ "GET /api/loans": new Response("<html>bad gateway</html>", { status: 502 }) });
    const error = await api("/api/loans").catch((caught: unknown) => caught);
    expect((error as ApiError).status).toBe(502);
    expect(explainError(error).retry).toBe("safe");
  });

  it("says how long to wait when the node says so", async () => {
    stubNode({ "POST /api/auth/sign-in": problem(429, "Too many attempts", { "retry-after": "42" }) });
    const error = await post("/api/auth/sign-in", {}).catch((caught: unknown) => caught);
    expect(explainError(error).message).toBe("Too many attempts. Try again in 42 seconds.");
  });

  it("keeps what a failing node says about itself off the screen", async () => {
    stubNode({
      "GET /api/loans": json(500, {
        type: "about:blank",
        title: "x",
        status: 500,
        detail: "stack trace at db.ts:41",
      }),
    });
    const explained = explainError(await api("/api/loans").catch((caught: unknown) => caught));
    expect(explained.detail).toBeUndefined();
    expect(explained.message).toMatch(/Nothing was changed/);
  });

  it("says the node is not responding when no answer comes back", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const error = await api("/api/config").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NetworkError);
    expect(explainError(error).message).toBe(
      "Your bank node is not responding. Check that it is running, then try again.",
    );
  });

  it("lets a cancelled request stay a cancellation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError")));
    await expect(api("/api/config")).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("the query client", () => {
  const signedIn = {
    officer: { id: "o", name: "Nimali Perera", email: "officer@bank-a.example" },
    csrfToken: "t",
  };
  const answer = (status: number) => () =>
    Promise.reject(new ApiError({ type: "about:blank", title: "No", status }));

  it("ends the session when any read is answered with 401", async () => {
    const client = makeQueryClient();
    client.setQueryData(SESSION_KEY, signedIn);
    await expect(client.fetchQuery({ queryKey: ["loans"], queryFn: answer(401) })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(client.getQueryData(SESSION_KEY)).toBeNull();
  });

  it("ends the session when any write is answered with 401", async () => {
    const client = makeQueryClient();
    client.setQueryData(SESSION_KEY, signedIn);
    const write = client.getMutationCache().build(client, { mutationFn: answer(401) });
    await expect(write.execute(undefined)).rejects.toBeInstanceOf(ApiError);
    expect(client.getQueryData(SESSION_KEY)).toBeNull();
  });

  it("keeps the session when a call is refused for another reason", async () => {
    const client = makeQueryClient();
    client.setQueryData(SESSION_KEY, signedIn);
    await expect(client.fetchQuery({ queryKey: ["loans"], queryFn: answer(403) })).rejects.toBeInstanceOf(
      ApiError,
    );
    expect(client.getQueryData(SESSION_KEY)).toEqual(signedIn);
  });
});
