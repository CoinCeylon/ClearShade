import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  consoleConfigFromEnv,
  CSP_NONCE_PLACEHOLDER,
  registerConsoleHost,
  type ConsoleConfig,
} from "../src/console-host.js";

const ENV = { BANK_ID: "bank-a", BANK_DISPLAY_NAME: "Bank A (Colombo)", BANK_ROLES: "lender" };
const PAGE = `<!doctype html><html><head><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}"></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>`;

let base: string;
let dist: string;
let app: FastifyInstance | undefined;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "console-host-"));
  dist = join(base, "dist");
  await mkdir(join(dist, "assets"), { recursive: true });
  // A file beside the built folder, which the host must never serve.
  await writeFile(join(base, "node.env"), "outside-the-console");
  await writeFile(join(dist, "index.html"), PAGE);
  await writeFile(join(dist, "assets", "app.js"), "export {};\n");
});
afterAll(() => rm(base, { recursive: true, force: true }));
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function host(env: Record<string, string> = ENV, consoleDist = dist) {
  app = Fastify();
  await registerConsoleHost(app, { config: consoleConfigFromEnv(env), consoleDist });
  return app;
}

/** The directives of a Content-Security-Policy header, by name. */
function directives(header: unknown): Record<string, string[]> {
  const found: Record<string, string[]> = {};
  for (const part of String(header).split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) found[name] = values;
  }
  return found;
}

describe("consoleConfigFromEnv", () => {
  it("describes the bank from the node's environment", () => {
    expect(consoleConfigFromEnv(ENV)).toEqual({
      bankId: "bank-a",
      displayName: "Bank A (Colombo)",
      theme: "bank-a",
      roles: ["lender"],
      networks: { cardano: "preprod", midnight: "preview" },
      explorers: {
        cardanoTx: "https://preprod.cardanoscan.io/transaction/{hash}",
        midnightTx: "https://preview.midnightexplorer.com/transactions/{hash}",
      },
    } satisfies ConsoleConfig);
  });

  it("reads several roles, and a theme that differs from the bank's ID", () => {
    const config = consoleConfigFromEnv({
      BANK_ID: "hamburg-handelsbank",
      BANK_DISPLAY_NAME: "Bank C (Hamburg)",
      BANK_THEME: "bank-c",
      BANK_ROLES: "lender, importer-bank",
    });
    expect(config.theme).toBe("bank-c");
    expect(config.roles).toEqual(["lender", "importer-bank"]);
  });

  it.each([
    ["an unknown theme", { ...ENV, BANK_THEME: "bank-z" }, /BANK_THEME/],
    ["a colour in place of a theme", { ...ENV, BANK_THEME: "#ff0000" }, /BANK_THEME/],
    ["an ID that names no theme and no theme given", { ...ENV, BANK_ID: "other-bank" }, /BANK_THEME/],
    ["no name", { ...ENV, BANK_DISPLAY_NAME: " " }, /BANK_DISPLAY_NAME/],
    ["no roles", { BANK_ID: "bank-a", BANK_DISPLAY_NAME: "Bank A" }, /BANK_ROLES/],
    ["an unknown role", { ...ENV, BANK_ROLES: "lender,admin" }, /BANK_ROLES/],
    ["no ID", { BANK_DISPLAY_NAME: "Bank A", BANK_ROLES: "lender" }, /BANK_ID/],
    [
      "an explorer link without {hash}",
      { ...ENV, CARDANO_TX_URL_TEMPLATE: "https://x.example/tx" },
      /CARDANO_TX/,
    ],
    [
      "an explorer link that is not https",
      { ...ENV, MIDNIGHT_TX_URL_TEMPLATE: "javascript:alert(1)//{hash}" },
      /MIDNIGHT_TX/,
    ],
  ])("refuses %s, naming the variable", (_, env, name) => {
    expect(() => consoleConfigFromEnv(env)).toThrow(name);
  });
});

describe("registerConsoleHost", () => {
  it("serves the page with a policy that allows code and data from this node only", async () => {
    const response = await (await host()).inject({ method: "GET", url: "/" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(response.headers["cache-control"]).toBe("no-store");

    const csp = directives(response.headers["content-security-policy"]);
    expect(csp["default-src"]).toEqual(["'self'"]);
    expect(csp["script-src"]).toEqual(["'self'"]);
    expect(csp["connect-src"]).toEqual(["'self'"]);
    expect(csp["img-src"]).toEqual(["'self'", "data:"]);
    expect(csp["font-src"]).toEqual(["'self'"]);
    expect(csp["object-src"]).toEqual(["'none'"]);
    expect(csp["base-uri"]).toEqual(["'none'"]);
    expect(csp["form-action"]).toEqual(["'self'"]);
    expect(csp["frame-ancestors"]).toEqual(["'none'"]);
    expect(String(response.headers["content-security-policy"])).not.toContain("unsafe");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("puts the nonce of the style policy into the page, a new one for each response", async () => {
    const server = await host();
    const nonces = [];
    for (const url of ["/", "/", "/claims"]) {
      const response = await server.inject({ method: "GET", url });
      const [self, nonce] = directives(response.headers["content-security-policy"])["style-src"] ?? [];
      expect(self).toBe("'self'");
      const value = /^'nonce-([A-Za-z0-9_-]{24})'$/.exec(nonce ?? "")?.[1];
      expect(value).toBeDefined();
      expect(response.body).toContain(`nonce="${value}"`);
      expect(response.body).not.toContain(CSP_NONCE_PLACEHOLDER);
      nonces.push(value);
    }
    expect(new Set(nonces).size).toBe(3);
  });

  it.each(["/claims", "/inbox/8f2c", "/sign-in?next=%2Fclaims", "/index.html"])(
    "returns the app for the page address %s",
    async (url) => {
      const response = await (await host()).inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('<div id="root">');
      expect(response.headers["content-security-policy"]).toBeDefined();
    },
  );

  it("serves the built files, under the same policy", async () => {
    const response = await (await host()).inject({ method: "GET", url: "/assets/app.js" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("javascript");
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it.each([
    ["GET", "/api/unknown"],
    ["GET", "/api"],
    ["POST", "/claims"],
    ["GET", "/assets/missing.js"],
    ["GET", "/favicon.ico"],
  ])("answers %s %s with a 404 problem document, not with the app", async (method, url) => {
    const response = await (await host()).inject({ method: method as "GET" | "POST", url });
    expect(response.statusCode).toBe(404);
    expect(response.headers["content-type"]).toContain("application/problem+json");
    expect(response.json()).toEqual({ type: "about:blank", title: "Not found", status: 404 });
  });

  it("does not serve files from outside the built folder", async () => {
    const server = await host();
    for (const url of ["/../node.env", "/assets/../../node.env", "/%2e%2e/node.env", "/..%2fnode.env"]) {
      const response = await server.inject({ method: "GET", url });
      expect(response.body).not.toContain("outside-the-console");
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("never sends a page as a plain file, where the nonce would be missing", async () => {
    await mkdir(join(dist, "help"), { recursive: true });
    await writeFile(join(dist, "help", "index.html"), `<p>a second page ${CSP_NONCE_PLACEHOLDER}</p>`);
    const server = await host();
    for (const url of ["/help/", "/help"]) {
      const response = await server.inject({ method: "GET", url });
      expect(response.body).not.toContain("a second page");
      expect(response.body).not.toContain(CSP_NONCE_PLACEHOLDER);
    }
  });

  it("tells each bank's console who it is, without a session", async () => {
    const answers = [];
    for (const [id, name, roles] of [
      ["bank-a", "Bank A (Colombo)", "lender"],
      ["bank-b", "Bank B (Colombo)", "lender"],
      ["bank-c", "Bank C (Hamburg)", "importer-bank"],
    ] as const) {
      const server = await host({ BANK_ID: id, BANK_DISPLAY_NAME: name, BANK_ROLES: roles });
      const response = await server.inject({ method: "GET", url: "/api/config" });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      answers.push(response.json<ConsoleConfig>());
      await server.close();
    }
    expect(answers.map((config) => [config.bankId, config.theme, config.displayName, config.roles])).toEqual([
      ["bank-a", "bank-a", "Bank A (Colombo)", ["lender"]],
      ["bank-b", "bank-b", "Bank B (Colombo)", ["lender"]],
      ["bank-c", "bank-c", "Bank C (Hamburg)", ["importer-bank"]],
    ]);
  });

  it("lets the node's own API routes answer before the fallback", async () => {
    const server = await host();
    server.get("/api/claims", () => ({ items: [] }));
    const response = await server.inject({ method: "GET", url: "/api/claims" });
    expect(response.json()).toEqual({ items: [] });
    expect(response.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("refuses to start without a built console, and says how to build it", async () => {
    const empty = await mkdtemp(join(tmpdir(), "console-empty-"));
    await expect(host(ENV, empty)).rejects.toThrow(/has not been built.*bank-console build/);
    await rm(empty, { recursive: true, force: true });
  });

  it("refuses a page with nowhere to put the nonce", async () => {
    const plain = await mkdtemp(join(tmpdir(), "console-plain-"));
    await writeFile(join(plain, "index.html"), "<!doctype html><title>x</title>");
    await expect(host(ENV, plain)).rejects.toThrow(CSP_NONCE_PLACEHOLDER);
    await rm(plain, { recursive: true, force: true });
  });
});
