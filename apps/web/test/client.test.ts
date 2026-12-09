// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, post, setCsrfToken } from "@/lib/api/client";
import { ApiError, NetworkError } from "@/lib/api/problem";

function respond(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers,
  });
}

let fetchStub: ReturnType<typeof vi.fn<typeof fetch>>;

/** The URL and the options of the one request the code under test made. */
function sent(): { url: string; init: RequestInit; headers: Headers } {
  expect(fetchStub).toHaveBeenCalledOnce();
  const [input, init] = fetchStub.mock.calls[0]!;
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return { url, init: init!, headers: new Headers(init!.headers) };
}

beforeEach(() => {
  fetchStub = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchStub);
  setCsrfToken(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe("api", () => {
  it("calls the API with the session cookie included", async () => {
    fetchStub.mockResolvedValue(respond(200, { ok: true }, { "content-type": "application/json" }));
    await expect(api("/v1/titles")).resolves.toEqual({ ok: true });
    const { url, init } = sent();
    expect(url).toMatch(/\/v1\/titles$/);
    expect(init.credentials).toBe("include");
    expect(init.method).toBe("GET");
  });

  it("sends no CSRF header on a GET, even when it has a token", async () => {
    setCsrfToken("csrf-token-1");
    fetchStub.mockResolvedValue(respond(200, {}, { "content-type": "application/json" }));
    await api("/v1/titles");
    expect(sent().headers.has("x-csrf-token")).toBe(false);
  });

  it("sends the CSRF header and a JSON content type on a POST", async () => {
    setCsrfToken("csrf-token-1");
    fetchStub.mockResolvedValue(respond(204));
    await expect(post("/v1/auth/sign-out")).resolves.toBeUndefined();
    await post("/v1/listings", { price: 5 }).catch(() => undefined);
    const [, init] = fetchStub.mock.calls[1]!;
    const headers = new Headers(init!.headers);
    expect(headers.get("x-csrf-token")).toBe("csrf-token-1");
    expect(headers.get("content-type")).toBe("application/json");
    expect(init!.body).toBe('{"price":5}');
  });

  it("sends no CSRF header before sign-in, when it has no token", async () => {
    fetchStub.mockResolvedValue(respond(204));
    await post("/v1/auth/sign-in", { email: "a@b.example", password: "x" });
    expect(sent().headers.has("x-csrf-token")).toBe(false);
  });

  it("passes the idempotency key through, and sends none unless asked", async () => {
    fetchStub.mockResolvedValue(respond(204));
    // Made per run, as the app does for every action that must not be repeated.
    const idempotencyKey = crypto.randomUUID();
    await post("/v1/titles", { blNumber: "DEMO 000123" }, { idempotencyKey });
    expect(sent().headers.get("idempotency-key")).toBe(idempotencyKey);

    fetchStub.mockClear();
    await post("/v1/auth/sign-out");
    expect(sent().headers.has("idempotency-key")).toBe(false);
  });

  it("leaves the content type of a file upload to the browser", async () => {
    fetchStub.mockResolvedValue(respond(204));
    const form = new FormData();
    form.set("file", new Blob(["%PDF"]), "bl.pdf");
    await api("/v1/documents", { method: "POST", body: form });
    expect(sent().headers.has("content-type")).toBe(false);
  });

  it("throws the API's problem, with its request ID", async () => {
    fetchStub.mockResolvedValue(
      respond(
        422,
        {
          type: "urn:clearshade:problem:validation-error",
          title: "Invalid",
          status: 422,
          detail: "Bad port",
          requestId: "req-aaaa1111",
        },
        { "content-type": "application/problem+json" },
      ),
    );
    const error = await api("/v1/titles").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).problem).toMatchObject({
      status: 422,
      detail: "Bad port",
      requestId: "req-aaaa1111",
    });
  });

  it("takes the request ID from the header when the problem has none", async () => {
    fetchStub.mockResolvedValue(
      respond(
        403,
        { type: "urn:clearshade:problem:forbidden", title: "Forbidden", status: 403 },
        { "content-type": "application/problem+json", "x-request-id": "req-bbbb2222" },
      ),
    );
    const error = (await api("/v1/titles").catch((e: unknown) => e)) as ApiError;
    expect(error.problem.requestId).toBe("req-bbbb2222");
  });

  it("turns an error that is not JSON into a problem by status, and shows none of its body", async () => {
    fetchStub.mockResolvedValue(
      respond(502, "<html><body>nginx upstream error at 10.0.0.7</body></html>", {
        "content-type": "text/html",
      }),
    );
    const error = (await api("/v1/titles").catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(502);
    expect(error.problem.type).toBe("urn:clearshade:problem:internal-error");
    expect(JSON.stringify(error.problem) + error.message).not.toMatch(/nginx|10\.0\.0\.7/);
  });

  it("survives a problem document that is malformed", async () => {
    fetchStub.mockResolvedValue(respond(400, "{not json", { "content-type": "application/problem+json" }));
    const error = (await api("/v1/titles").catch((e: unknown) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
  });

  it("reads Retry-After on a 429", async () => {
    fetchStub.mockResolvedValue(
      respond(
        429,
        { type: "urn:clearshade:problem:rate-limited", title: "Slow down", status: 429 },
        { "content-type": "application/problem+json", "retry-after": "42" },
      ),
    );
    const error = (await post("/v1/auth/sign-in", {}).catch((e: unknown) => e)) as ApiError;
    expect(error.retryAfterSeconds).toBe(42);
    expect(error.message).toBe("Too many attempts, try again in 42 seconds.");
  });

  it("reports an unreachable server as a network error", async () => {
    fetchStub.mockRejectedValue(new TypeError("fetch failed"));
    await expect(api("/v1/titles")).rejects.toBeInstanceOf(NetworkError);
  });

  it("lets a caller's own cancellation through unchanged", async () => {
    fetchStub.mockRejectedValue(new DOMException("Aborted", "AbortError"));
    await expect(api("/v1/titles")).rejects.toMatchObject({ name: "AbortError" });
  });
});
