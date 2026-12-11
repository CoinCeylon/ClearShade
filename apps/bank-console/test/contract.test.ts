// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { CONSOLE_CALLS, routeOf } from "../src/api/contract/index.js";

/*
 * The console reaches its node through the functions of src/api/contract/ and in no other way.
 * That is what makes CONSOLE_CALLS the whole list, and the two contract tests (this package's
 * against the stand-in, the bank node's against the real node) a check of everything the
 * screens send and read.
 */

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sources(dir = SRC): { path: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name)
      ? [{ path: relative(SRC, path), text: readFileSync(path, "utf8") }]
      : [];
  });
}
/** The text without comments, so a path named in a comment does not count as a request. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const files = sources();
const contract = files.filter(
  ({ path }) => path.startsWith("api/contract/") && path !== "api/contract/index.ts",
);
const screens = files.filter(({ path }) => !path.startsWith("api/contract/") && path !== "api/client.ts");

describe("how the console reaches its node", () => {
  it("has the files this test reads", () => {
    expect(contract.map(({ path }) => path).sort()).toEqual([
      "api/contract/config.ts",
      "api/contract/financing.ts",
      "api/contract/loans.ts",
      "api/contract/sales.ts",
      "api/contract/session.ts",
      "api/contract/tx.ts",
    ]);
    expect(screens.length).toBeGreaterThan(30);
  });

  it("makes no request outside src/api/contract: no fetch, no path of the node, no other channel", () => {
    const channels: [string, RegExp][] = [
      ["fetch", /\bfetch\s*\(/],
      ["a path of the node's API", /["'`]\/api\//],
      ["the request helpers of client.ts", /import\s*\{[^}]*\b(api|post)\b[^}]*\}\s*from\s*["'][^"']*client/],
      ["XMLHttpRequest", /\bXMLHttpRequest\b/],
      ["EventSource", /\bEventSource\b/],
      ["WebSocket", /\bWebSocket\b/],
      ["sendBeacon", /\bsendBeacon\b/],
    ];
    const found = screens.flatMap(({ path, text }) =>
      channels.filter(([, pattern]) => pattern.test(code(text))).map(([name]) => `${path}: ${name}`),
    );
    expect(found).toEqual([]);
  });

  it("names every request of the contract in CONSOLE_CALLS, each once", () => {
    // One `api<…>(` or `post<…>(` for each call the console can make.
    const requests = contract.flatMap(({ text }) => code(text).match(/\b(?:api|post)<[^>]+>\(/g) ?? []);
    const routes = Object.values(CONSOLE_CALLS).map(({ route }) => route);
    expect(requests).toHaveLength(routes.length);
    expect(new Set(routes).size).toBe(routes.length);
    expect(new Set(Object.values(CONSOLE_CALLS).map(({ call }) => call)).size).toBe(routes.length);
    // Every path of the node that the contract writes is the path of one of those routes.
    const written = contract.flatMap(({ text }) => code(text).match(/["'`]\/api\/[^"'`]*["'`]/g) ?? []);
    expect(written.length).toBeGreaterThanOrEqual(routes.length);
    for (const literal of written) {
      const path = literal.slice(1, -1).replace(/\$\{[^}]*\}/g, "x");
      expect(
        routes.some((route) => route.endsWith(` ${routeOf("GET", path).slice(4)}`)),
        literal,
      ).toBe(true);
    }
  });

  it("writes a route as the node routes it", () => {
    expect(routeOf("get", "/api/inbox?status=declined")).toBe("GET /api/inbox");
    expect(routeOf("GET", "/api/inbox/9b2e/due-diligence")).toBe("GET /api/inbox/:id/due-diligence");
    expect(routeOf("GET", "/api/listings/pending")).toBe("GET /api/listings/pending");
    expect(routeOf("POST", "/api/listings/ls-1/approve")).toBe("POST /api/listings/:id/approve");
    expect(routeOf("POST", "/api/mode-a/ma-1/sign-release")).toBe("POST /api/mode-a/:id/sign-release");
    expect(routeOf("POST", "/api/alerts/al-1/ack")).toBe("POST /api/alerts/:id/ack");
    expect(routeOf("POST", "/api/shipments/check")).toBe("POST /api/shipments/check");
  });
});
