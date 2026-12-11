import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ConfigError } from "../src/config.js";
import { CSP_NONCE_PLACEHOLDER } from "../src/console-host.js";
import { DeploymentError } from "../src/midnight/deployment.js";
import { SECRET_FILES, SecretsError } from "../src/secrets.js";
import { prepare, startFailureMessage } from "../src/start.js";
import {
  expectProblem,
  secretForms,
  testApp,
  TEST_SECRETS,
  validEnv,
  writeSecretFiles,
  type TestApp,
} from "./helpers.js";

let current: TestApp | undefined;
afterEach(async () => {
  await current?.app.close();
  current = undefined;
});

async function node(options: Parameters<typeof testApp>[0] = {}): Promise<TestApp> {
  current = await testApp(options);
  return current;
}

describe("starting a bank node", () => {
  /** A complete environment with deployment records that exist. */
  function startEnv() {
    const files = writeSecretFiles();
    const cardano = join(files.dir, "preprod.json");
    const midnight = join(files.dir, "midnight-preview.json");
    writeFileSync(cardano, JSON.stringify({ network: "preprod" }));
    writeFileSync(midnight, JSON.stringify({ network: "preview", contractAddress: "0200feedface" }));
    const env: Record<string, string> = {
      ...validEnv(files),
      CARDANO_DEPLOYMENT: cardano,
      MIDNIGHT_DEPLOYMENT: midnight,
    };
    return { files, env };
  }

  it("has everything it needs with a complete environment, secret files and deployment records", () => {
    const { env } = startEnv();
    const prepared = prepare(env);
    expect(prepared.config.BANK_ID).toBe("bank-a");
    expect(prepared.contractAddress).toBe("0200feedface");
    // Every secret, the session secret included, is known to the scrubber before anything runs.
    for (const form of secretForms().filter((form) => !form.includes("abandon")))
      expect(prepared.scrubber.holds(form), form).toBe(true);
  });

  it("stops with a clear error when a variable is missing", () => {
    const { env } = startEnv();
    let failure: unknown;
    try {
      prepare({ ...env, DATABASE_URL: undefined });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ConfigError);
    expect(startFailureMessage(failure)).toBe(
      [
        "Invalid configuration. The bank node did not start.",
        "  DATABASE_URL: missing. Expected a postgres:// URL.",
        "See apps/bank-node/.env.example for every variable.",
      ].join("\n"),
    );
  });

  it("stops with a clear error when a secret file is missing", () => {
    const { env, files } = startEnv();
    rmSync(join(files.dir, SECRET_FILES.oneTimeRoot));
    let failure: unknown;
    try {
      prepare(env);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(SecretsError);
    const message = startFailureMessage(failure);
    expect(message).toContain("The bank node's secret files are not ready. It did not start.");
    expect(message).toContain(`${join(files.dir, SECRET_FILES.oneTimeRoot)}: missing`);
    expect(message).toContain("keys:init");
  });

  it("stops with a clear error when the registry was not deployed", () => {
    const { env } = startEnv();
    let failure: unknown;
    try {
      prepare({ ...env, MIDNIGHT_DEPLOYMENT: join(tmpdir(), "no-such-deployment.json") });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DeploymentError);
    expect(startFailureMessage(failure)).toBe(
      "MIDNIGHT_DEPLOYMENT names a file that cannot be read. Deploy first, or correct the path.",
    );
  });

  it("prints only the class of any other failure, whose message could hold a secret", () => {
    const leaky = new TypeError(`cannot open wallet with seed ${TEST_SECRETS.walletSeed}`);
    expect(startFailureMessage(leaky)).toBe("The bank node did not start: TypeError");
    expect(startFailureMessage("text")).toBe("The bank node did not start: unknown error");
  });
});

describe("the bank node's API", () => {
  it("answers an unknown address with a 404 problem document", async () => {
    const { app } = await node();
    for (const url of ["/", "/api/nothing", "/v1/titles", "/api/config/extra"])
      expectProblem(await app.inject({ method: "GET", url }), 404, "not-found");
    expectProblem(await app.inject({ method: "POST", url: "/api/config" }), 404, "not-found");
  });

  it("sends the security headers of a JSON API", async () => {
    const { app } = await node();
    const response = await app.inject({ method: "GET", url: "/api/config" });
    expect(response.headers["content-security-policy"]).toBe("default-src 'none';frame-ancestors 'none'");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    expect(response.headers["x-powered-by"]).toBeUndefined();
  });

  it("sends Strict-Transport-Security in production", async () => {
    const { app } = await node({ env: { NODE_ENV: "production" } });
    const response = await app.inject({ method: "GET", url: "/api/config" });
    expect(response.headers["strict-transport-security"]).toBe("max-age=15552000; includeSubDomains");
  });

  it("gives every request an ID, and takes the caller's only when it is safe", async () => {
    const { app } = await node();
    const own = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "req-abcdef12" },
    });
    expect(own.headers["x-request-id"]).toBe("req-abcdef12");
    const unsafe = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "bad id {}" },
    });
    expect(unsafe.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    const none = await app.inject({ method: "GET", url: "/healthz" });
    expect(none.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("logs one line per request, with the route pattern and never the raw address", async () => {
    const { app, logs } = await node();
    await app.inject({
      method: "GET",
      url: "/api/config?bill=BL-99887766",
      headers: { "x-request-id": "req-abcdef12" },
    });
    await app.inject({ method: "GET", url: "/api/unknown/BL-99887766" });

    const lines = logs.records().filter((record) => record.msg === "request completed");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      method: "GET",
      route: "/api/config",
      statusCode: 200,
      requestId: "req-abcdef12",
    });
    expect(lines[1]).toMatchObject({ method: "GET", statusCode: 404 });
    expect(lines[1]?.route).toBeUndefined();
    expect(logs.text).not.toContain("BL-99887766");
    for (const line of lines)
      expect(Object.keys(line).sort()).toEqual(
        [
          "durationMs",
          "hostname",
          "level",
          "method",
          "msg",
          "pid",
          "requestId",
          "route",
          "statusCode",
          "time",
        ].filter((key) => key !== "route" || line.route !== undefined),
      );
  });

  it("answers an unexpected error with fixed text, and keeps what the error said for the log", async () => {
    const { app, logs } = await node();
    // Every route under /api says who may call it (#39); these two are open to anyone.
    const OPEN = { config: { access: "public" } } as const;
    app.get("/api/test/fails", OPEN, () => {
      throw new Error("the ledger table is on fire");
    });
    app.get("/api/test/upstream", OPEN, () => {
      throw Object.assign(new Error("upstream said no"), { statusCode: 404 });
    });

    const failed = await app.inject({ method: "GET", url: "/api/test/fails" });
    const problem = expectProblem(failed, 500, "internal-error");
    expect(problem.detail).toBe(
      "The bank node failed to handle the request. Quote the request ID when reporting it.",
    );
    expect(failed.body).not.toContain("on fire");
    expect(failed.body).not.toContain("stack");
    expect(logs.text).toContain("the ledger table is on fire");
    // A library error that carries a status of its own is still a failure of ours.
    const upstream = await app.inject({ method: "GET", url: "/api/test/upstream" });
    expectProblem(upstream, 500, "internal-error");
    expect(upstream.body).not.toContain("upstream said no");
  });

  it("answers a body that is not JSON, or too large, with a problem document", async () => {
    const { app } = await node();
    expectProblem(
      await app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        payload: "{ not json",
        headers: { "content-type": "application/json" },
      }),
      400,
      "validation-error",
    );
    expectProblem(
      await app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        payload: JSON.stringify({ email: "a@b.test", password: "x".repeat(1_100_000) }),
        headers: { "content-type": "application/json" },
      }),
      413,
      "payload-too-large",
    );
  });

  it("stops the wallet and ends the database pool when it closes, once each", async () => {
    let stopped = 0;
    const { app, poolEnded } = await testApp({
      deps: {
        midnight: {
          stop: () => {
            stopped += 1;
            return Promise.resolve();
          },
        },
      },
    });
    expect(stopped).toBe(0);
    expect(poolEnded()).toBe(0);

    await app.close();

    expect(stopped).toBe(1);
    expect(poolEnded()).toBe(1);
  });
});

describe("closing a bank node", () => {
  it("stops the saga first, then the wallet, then the database pool", async () => {
    const order: string[] = [];
    const stopper = (name: string) => ({
      stop: () => {
        order.push(name);
        return Promise.resolve();
      },
    });
    const { app, poolEnded } = await testApp({
      deps: { saga: stopper("saga"), midnight: stopper("wallet") },
    });
    await app.close();
    // No saga step may start on a node whose wallet or database is already gone.
    expect(order).toEqual(["saga", "wallet"]);
    expect(poolEnded()).toBe(1);
  });
});

describe("the bank node with the console mounted", () => {
  const dist = join(mkdtempSync(join(tmpdir(), "bank-node-console-")), "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(
    join(dist, "index.html"),
    `<!doctype html><html><head><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}"></head><body><div id="root"></div></body></html>`,
  );
  writeFileSync(join(dist, "assets", "app.js"), "export {};\n");

  it("serves the console and its files from the node's own origin", async () => {
    const { app } = await node({ env: { CONSOLE_DIST: dist } });

    const page = await app.inject({ method: "GET", url: "/claims" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.body).toContain('<div id="root">');
    expect(String(page.headers["content-security-policy"])).toContain("default-src 'self'");

    const script = await app.inject({ method: "GET", url: "/assets/app.js" });
    expect(script.statusCode).toBe(200);
    expect(script.body).toBe("export {};\n");
  });

  it("still serves the API beside it, and answers an unknown API address with a 404", async () => {
    const { app } = await node({ env: { CONSOLE_DIST: dist } });

    const config = await app.inject({ method: "GET", url: "/api/config" });
    expect(config.json()).toMatchObject({
      bankId: "bank-a",
      displayName: "Bank A (Colombo)",
      theme: "bank-a",
    });
    expect((await app.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ status: "ok" });
    expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    expectProblem(await app.inject({ method: "GET", url: "/api/me" }), 401, "unauthenticated");

    const missing = await app.inject({ method: "GET", url: "/api/nothing" });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers["content-type"]).toContain("application/problem+json");
  });

  it("refuses to start when the console has not been built", async () => {
    await expect(testApp({ env: { CONSOLE_DIST: join(tmpdir(), "no-console-here") } })).rejects.toThrow(
      "The bank console has not been built",
    );
  });
});
