import { hmacSha256, utf8 } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { changesState, csrfTokenFor, csrfTokenMatches, originMatches } from "../../src/auth/csrf.js";

const SECRET = Buffer.alloc(32, 1);
const SESSION = "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c";

describe("CSRF tokens", () => {
  it("is base64url of HMAC-SHA-256(secret, csrf: + session ID)", () => {
    const expected = Buffer.from(hmacSha256(SECRET, utf8(`csrf:${SESSION}`))).toString("base64url");
    expect(csrfTokenFor(SECRET, SESSION)).toBe(expected);
    expect(expected).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("differs for another session and for another secret", () => {
    const token = csrfTokenFor(SECRET, SESSION);
    expect(csrfTokenFor(SECRET, SESSION.replace("3f", "4f"))).not.toBe(token);
    expect(csrfTokenFor(Buffer.alloc(32, 2), SESSION)).not.toBe(token);
  });

  it("matches only the exact token of the session", () => {
    const token = csrfTokenFor(SECRET, SESSION);
    expect(csrfTokenMatches(SECRET, SESSION, token)).toBe(true);
    for (const presented of [
      undefined,
      "",
      token.slice(0, -1),
      `${token}A`,
      token.toUpperCase(),
      `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`,
      [token],
      csrfTokenFor(SECRET, "another-session"),
      csrfTokenFor(Buffer.alloc(32, 2), SESSION),
    ])
      expect(csrfTokenMatches(SECRET, SESSION, presented), String(presented)).toBe(false);
  });

  it("takes an origin only if it is exactly the web app's", () => {
    const web = "http://localhost:3000";
    expect(originMatches(web, web)).toBe(true);
    for (const origin of [
      undefined,
      "",
      "null",
      "http://localhost:3001",
      "https://localhost:3000",
      `${web}/`,
      `${web}.evil.example`,
      [web],
    ])
      expect(originMatches(web, origin), String(origin)).toBe(false);
  });

  it("checks every method that can change something", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"])
      expect(changesState(method), method).toBe(true);
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) expect(changesState(method), method).toBe(false);
  });
});
