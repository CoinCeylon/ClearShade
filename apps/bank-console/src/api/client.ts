import { ApiError, NetworkError, ProblemSchema, type Problem } from "./problem.js";

/*
 * The only way the console talks to anything: its own bank node, at the address the page came from.
 *
 * There is no base URL here and no way to configure one. A path that does not start with `/api/`
 * is refused before any request is made, so nothing in the console can call the platform or any
 * other host by mistake (threat T24). The node's Content-Security-Policy refuses it a second time.
 *
 * The session is an httpOnly cookie that the node sets, so this file never sees it. The CSRF token
 * comes from `GET /api/me` and is kept in memory only.
 */

let csrfToken: string | undefined;

export function setCsrfToken(token: string | undefined): void {
  csrfToken = token;
}

/** Thrown for a path that is not on this node's API. A fault in the console's own code. */
export class NotOwnNodeError extends Error {
  constructor(path: string) {
    super(`The console may only call its own node under /api/. Refused: ${path.slice(0, 80)}`);
    this.name = "NotOwnNodeError";
  }
}

const OWN_API_PATH = /^\/api\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]*$/;

/** True for `/api/…` on this origin: no scheme, no host, no `//`, no backslash, no `..`. */
export function isOwnApiPath(path: string): boolean {
  return OWN_API_PATH.test(path) && !path.includes("//") && !path.split(/[/?]/).includes("..");
}

export type ApiInit = RequestInit & {
  /** One per officer action, kept across retries, so a retry cannot do the action twice. */
  idempotencyKey?: string;
};

export async function api<T>(path: string, init: ApiInit = {}): Promise<T> {
  if (!isOwnApiPath(path)) throw new NotOwnNodeError(path);

  const { idempotencyKey, ...request } = init;
  const headers = new Headers(request.headers);
  const method = (request.method ?? "GET").toUpperCase();

  headers.set("accept", "application/json, application/problem+json");
  if (method !== "GET" && method !== "HEAD" && csrfToken) headers.set("x-csrf-token", csrfToken);
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  if (request.body != null) headers.set("content-type", "application/json");

  let response: Response;
  try {
    response = await fetch(path, {
      ...request,
      method,
      headers,
      credentials: "same-origin",
      redirect: "error",
    });
  } catch (error) {
    // A caller that cancels its own request should see the cancellation, not "node not responding".
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new NetworkError();
  }

  if (response.ok) {
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  const requestId = response.headers.get("x-request-id") ?? undefined;
  const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);

  let problem: Problem = {
    type: "about:blank",
    title: `HTTP ${response.status}`,
    status: response.status,
    ...(requestId ? { requestId } : {}),
  };
  if (response.headers.get("content-type")?.includes("application/problem+json")) {
    // A malformed problem document must not hide the fact that the request failed.
    const parsed = ProblemSchema.safeParse(await response.json().catch(() => undefined));
    // The status of the answer itself wins over what the document says about it.
    if (parsed.success)
      problem = { ...parsed.data, status: response.status, requestId: parsed.data.requestId ?? requestId };
  }
  throw new ApiError(problem, Number.isFinite(retryAfter) ? retryAfter : undefined);
}

/** The options of a request that a caller may cancel. */
export const withSignal = (signal?: AbortSignal): ApiInit => (signal ? { signal } : {});

/** JSON body helper, so callers do not repeat `JSON.stringify`. */
export function post<T>(path: string, body?: unknown, init: ApiInit = {}): Promise<T> {
  return api<T>(path, {
    ...init,
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
