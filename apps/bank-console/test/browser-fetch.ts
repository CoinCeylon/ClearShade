/*
 * The browser's side of `fetch`, for tests that drive a node with the console's own calls: the
 * stand-in (test/stand-in-contract.test.ts) and the real bank node
 * (apps/bank-node/test/console-contract.test.ts, which imports this file).
 *
 * It does what a browser does and the console's code relies on: a path is resolved against the
 * one origin the page came from; the cookies the server sets are kept and sent back, each for
 * the exact host that set it; `Max-Age=0` deletes one; a request that changes state carries an
 * Origin. Every request and every cookie is kept, so a test can say what really went over the
 * wire. No React, no DOM and no server framework here: only `fetch`'s own types.
 */

/** What a server's `inject` takes and gives (Fastify's light-my-request, reduced to what is used). */
export type InjectRequest = {
  method: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  payload?: string;
};
export type InjectAnswer = {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
};
export type Inject = (request: InjectRequest) => Promise<InjectAnswer>;

/** A cookie as the server set it. */
export type BrowserCookie = {
  name: string;
  value: string;
  /** The attributes, lower-cased: `httponly`, `secure`, `samesite`, `path`, `max-age`, `domain`. */
  attributes: Record<string, string>;
};

export type SentRequest = {
  method: string;
  /** The path with its query, as the console wrote it. */
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
  status: number;
  /** The headers of the answer, lower-cased, without `set-cookie`. */
  answered: Record<string, string>;
};

export type Browser = {
  /** In place of the global `fetch`. */
  fetch: typeof fetch;
  /** The cookies held now, by name. */
  cookies: Map<string, BrowserCookie>;
  /** Every `Set-Cookie` the server sent, in order, deletions included. */
  setCookies: BrowserCookie[];
  /** Every request sent, in order, with the status it got. */
  requests: SentRequest[];
};

function parseSetCookie(line: string): BrowserCookie {
  const [pair = "", ...rest] = line.split(";");
  const at = pair.indexOf("=");
  const attributes: Record<string, string> = {};
  for (const part of rest) {
    const [key = "", ...value] = part.trim().split("=");
    attributes[key.toLowerCase()] = value.join("=");
  }
  return { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), attributes };
}

/**
 * A browser with one tab on `origin` (such as "http://bank-a.localhost:4101"), talking to the
 * server behind `inject`.
 */
export function browser(inject: Inject, origin: string): Browser {
  const { host } = new URL(origin);
  const cookies = new Map<string, BrowserCookie>();
  const setCookies: BrowserCookie[] = [];
  const requests: SentRequest[] = [];

  const send = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    if (typeof input !== "string") throw new TypeError("the console calls fetch with a path");
    // A browser refuses to leave the page's origin when the console gives it a path.
    const target = new URL(input, origin);
    if (target.origin !== origin) throw new TypeError(`fetch left the page's origin: ${target.origin}`);
    if (init.signal?.aborted) throw new DOMException("The request was aborted", "AbortError");

    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") throw new TypeError(`the console never sends ${method}`);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => {
      headers[key] = value;
    });
    headers.host = host;
    if (method !== "GET") headers.origin = origin;
    headers["sec-fetch-site"] = "same-origin";
    if (init.credentials !== "omit" && cookies.size > 0)
      headers.cookie = [...cookies.values()].map(({ name, value }) => `${name}=${value}`).join("; ");
    const body = typeof init.body === "string" ? init.body : undefined;

    const path = `${target.pathname}${target.search}`;
    const answer = await inject({
      method,
      url: path,
      headers,
      ...(body === undefined ? {} : { payload: body }),
    });
    const answered: Record<string, string> = {};
    for (const [name, value] of Object.entries(answer.headers))
      if (name !== "set-cookie" && value !== undefined) answered[name.toLowerCase()] = String(value);
    requests.push({ method, path, headers, body, status: answer.statusCode, answered });

    const set = answer.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [String(set)]) {
      const cookie = parseSetCookie(line);
      setCookies.push(cookie);
      // A cookie for another host than this one is not this tab's to keep.
      if (cookie.attributes.domain !== undefined && cookie.attributes.domain !== target.hostname) continue;
      if (cookie.attributes["max-age"] === "0" || cookie.value === "") cookies.delete(cookie.name);
      else cookies.set(cookie.name, cookie);
    }

    if (answer.statusCode >= 300 && answer.statusCode < 400 && init.redirect === "error")
      throw new TypeError("the server redirected, and the console follows no redirect");
    const empty = answer.statusCode === 204 || answer.statusCode === 304;
    return new Response(empty ? null : answer.body, { status: answer.statusCode, headers: answered });
  };

  return { fetch: send, cookies, setCookies, requests };
}
