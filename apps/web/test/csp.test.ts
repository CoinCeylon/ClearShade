// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCsp, originOf } from "@/lib/csp";
import { proxy } from "@/proxy";

/** One directive of a policy, as its list of sources. */
function directive(csp: string, name: string): string[] {
  const found = csp
    .split(";")
    .map((part) => part.trim().split(/\s+/))
    .find(([first]) => first === name);
  if (!found) throw new Error(`policy has no ${name}`);
  return found.slice(1);
}

function run(nodeEnv: "production" | "development", path = "/sign-in") {
  vi.stubEnv("NODE_ENV", nodeEnv);
  const response = proxy(new NextRequest(`http://localhost:3000${path}`));
  const csp = response.headers.get("content-security-policy") ?? "";
  return { response, csp };
}

afterEach(() => vi.unstubAllEnvs());

describe("security headers from proxy.ts", () => {
  it("in production, scripts run only from this site or with this request's nonce", () => {
    const { csp } = run("production");
    const scripts = directive(csp, "script-src");
    expect(scripts).not.toContain("'unsafe-inline'");
    expect(scripts).not.toContain("'unsafe-eval'");
    expect(scripts).toContain("'self'");
    expect(scripts).toContain("'strict-dynamic'");
    expect(scripts.filter((source) => source.startsWith("'nonce-"))).toHaveLength(1);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
  });

  it("sends the whole policy agreed in issue #17", () => {
    const { csp } = run("production");
    const nonce = directive(csp, "script-src").find((source) => source.startsWith("'nonce-"));
    expect(directive(csp, "default-src")).toEqual(["'self'"]);
    expect(directive(csp, "style-src")).toEqual(["'self'", nonce]);
    expect(directive(csp, "img-src")).toEqual(["'self'", "data:", "blob:"]);
    expect(directive(csp, "font-src")).toEqual(["'self'"]);
    expect(directive(csp, "object-src")).toEqual(["'none'"]);
    expect(directive(csp, "base-uri")).toEqual(["'none'"]);
    expect(directive(csp, "form-action")).toEqual(["'self'"]);
    expect(directive(csp, "frame-ancestors")).toEqual(["'none'"]);
    // The stand-in API and the chain relay are this site, so the browser may call nowhere else.
    expect(directive(csp, "connect-src")).toEqual(["'self'"]);
  });

  it("makes a new nonce for every request", () => {
    const nonces = new Set(
      Array.from({ length: 20 }, () =>
        directive(run("production").csp, "script-src").find((s) => s.startsWith("'nonce-")),
      ),
    );
    expect(nonces.size).toBe(20);
  });

  it("allows eval in development only, for the framework's tooling", () => {
    expect(directive(run("development").csp, "script-src")).toContain("'unsafe-eval'");
    expect(directive(run("development").csp, "script-src")).not.toContain("'unsafe-inline'");
  });

  it("sends the other security headers", () => {
    const { response } = run("production");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    const permissions = response.headers.get("permissions-policy") ?? "";
    for (const feature of ["camera=()", "microphone=()", "geolocation=()"])
      expect(permissions).toContain(feature);
  });
});

describe("WebAssembly, for the wallet library", () => {
  // Mesh compiles WebAssembly when it loads. Only the importer's pages load it (issue #47).
  it.each(["/importer", "/importer/offers", "/importer/titles/abc", "/importer?x=1"])(
    "%s may compile WebAssembly, and still may not eval",
    (path) => {
      const scripts = directive(run("production", path).csp, "script-src");
      expect(scripts).toContain("'wasm-unsafe-eval'");
      expect(scripts).not.toContain("'unsafe-eval'");
      expect(scripts).not.toContain("'unsafe-inline'");
      // Nothing else is added for these pages.
      expect(scripts.filter((source) => !source.startsWith("'nonce-"))).toEqual([
        "'self'",
        "'strict-dynamic'",
        "'wasm-unsafe-eval'",
      ]);
    },
  );

  it.each([
    "/",
    "/sign-in",
    "/sign-in?next=/importer",
    "/exporter",
    "/carrier/issue",
    "/verify",
    "/importerx",
    "/importers/offers",
    "/x/importer",
    "/mock-api/v1/me/wallet",
    "/api/chain/tip",
  ])("%s may not compile WebAssembly", (path) => {
    expect(run("production", path).csp).not.toContain("wasm");
  });

  it("the rest of the policy is the same on the importer's pages", () => {
    const rest = (path: string) =>
      run("production", path)
        .csp.split(";")
        .map((part) => part.trim().replace(/'nonce-[^']+'/, "'nonce'"))
        .filter((part) => !part.startsWith("script-src"));
    expect(rest("/importer")).toEqual(rest("/sign-in"));
  });

  it("buildCsp adds it only when asked", () => {
    const input = { nonce: "abc", development: false, connect: [] };
    expect(buildCsp(input)).not.toContain("wasm");
    expect(buildCsp({ ...input, wasm: false })).not.toContain("wasm");
    expect(directive(buildCsp({ ...input, wasm: true }), "script-src")).toEqual([
      "'self'",
      "'nonce-abc'",
      "'strict-dynamic'",
      "'wasm-unsafe-eval'",
    ]);
  });
});

describe("the verify page's referrer", () => {
  // A bill's QR link carries the document salt in its query; explorers linked from the page must not see it.
  it.each(["/verify", `/verify?t=${"71".repeat(32)}&s=${"40".repeat(32)}`, `/verify/${"71".repeat(32)}`])(
    "sends no referrer from %s",
    (path) => {
      expect(run("production", path).response.headers.get("referrer-policy")).toBe("no-referrer");
    },
  );

  it("leaves other pages on the site-wide policy", () => {
    for (const path of ["/", "/sign-in", "/verifying", "/exporter/titles"])
      expect(run("production", path).response.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
  });
});

describe("buildCsp", () => {
  it("lists each outside origin once, and nothing else", () => {
    const csp = buildCsp({
      nonce: "abc",
      development: false,
      connect: [
        originOf("http://127.0.0.1:4000/v1"),
        originOf("https://preprod.koios.rest/api/v1"),
        originOf("http://127.0.0.1:4000"),
        undefined,
      ],
    });
    expect(directive(csp, "connect-src")).toEqual([
      "'self'",
      "http://127.0.0.1:4000",
      "https://preprod.koios.rest",
    ]);
  });

  it("treats a relative API address as this site", () => {
    expect(originOf("/mock-api")).toBeUndefined();
    expect(originOf(undefined)).toBeUndefined();
  });
});
