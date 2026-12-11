import { config } from "../config";
import { ApiError, NetworkError, ProblemSchema, problemFromStatus } from "./problem";

/*
 * The only way the web app talks to the platform API.
 *
 * The session is an httpOnly cookie that the API sets, so this file never sees it. The CSRF token
 * comes from `GET /v1/auth/session` and is kept in memory only: nothing here writes to
 * localStorage or sessionStorage.
 */

let csrfToken: string | undefined;

export function setCsrfToken(token: string | undefined): void {
  csrfToken = token;
}

export type ApiInit = RequestInit & {
  /**
   * Required by the API on every POST that builds, signs or submits a transaction. Create one with
   * `crypto.randomUUID()` per user action and keep it in the mutation variables, so a retry of the
   * same action reuses the same key.
   */
  idempotencyKey?: string;
};

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  const { idempotencyKey, ...request } = init;
  const headers = new Headers(request.headers);
  const method = (request.method ?? "GET").toUpperCase();

  headers.set("accept", "application/json, application/problem+json");
  if (method !== "GET" && method !== "HEAD" && csrfToken) headers.set("x-csrf-token", csrfToken);
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  // A caller that already named a type (a PDF upload) keeps it. FormData lets the browser set the boundary.
  if (request.body != null && !(request.body instanceof FormData) && !headers.has("content-type"))
    headers.set("content-type", "application/json");

  let response: Response;
  try {
    response = await fetch(`${config.apiUrl}${path}`, {
      ...request,
      method,
      headers,
      credentials: "include",
    });
  } catch (error) {
    // A caller that cancels its own request should see the cancellation, not "server unreachable".
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new NetworkError();
  }

  if (response.ok) {
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  const requestId = response.headers.get("x-request-id") ?? undefined;
  const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  const retryAfterSeconds = Number.isFinite(retryAfter) ? retryAfter : undefined;

  let problem = problemFromStatus(response.status, requestId);
  if (response.headers.get("content-type")?.includes("application/problem+json")) {
    // A malformed problem document must not hide the fact that the request failed.
    const parsed = ProblemSchema.safeParse(await response.json().catch(() => undefined));
    if (parsed.success) problem = { ...parsed.data, requestId: parsed.data.requestId ?? requestId };
  }
  throw new ApiError(problem, retryAfterSeconds);
}

/** JSON body helper, so callers do not repeat `JSON.stringify`. */
export function post<T>(path: string, body?: unknown, init: ApiInit = {}): Promise<T> {
  return api<T>(path, {
    ...init,
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
