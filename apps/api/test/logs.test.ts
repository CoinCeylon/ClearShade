import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import type { App } from "../src/app.js";
import { REDACT_PATHS, REDACTED, SENSITIVE_KEYS } from "../src/logging.js";
import { testApp } from "./helpers.js";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

// Made-up values, in no real format. Each is distinct so a leak can be told apart.
const SECRETS = {
  authorization: "Bearer fake-authorization-0001",
  cookie: "cs_session=fake-cookie-0002",
  csrf: "fake-csrf-0003",
  password: "fake-password-0004",
  apiKey: "fake-api-key-0005",
  blNumber: "FAKEBL0006",
  query: "fake-query-0007",
};

const HEADERS = {
  authorization: SECRETS.authorization,
  cookie: SECRETS.cookie,
  "x-csrf-token": SECRETS.csrf,
  "content-type": "application/json",
};
const BODY = { password: SECRETS.password, apiKey: SECRETS.apiKey, blNumber: SECRETS.blNumber };

function expectNoSecret(text: string): void {
  for (const [name, value] of Object.entries(SECRETS)) {
    expect(text, name).not.toContain(value);
    // The credential part alone, without "Bearer " or the cookie name.
    expect(text, name).not.toContain(value.replace(/^Bearer |^cs_session=/, ""));
  }
}

describe("logs", () => {
  it("logs_redact_secrets", async () => {
    // The most talkative level: if anything would be logged, it is logged here.
    const built = await testApp({ env: { LOG_LEVEL: "trace" } });
    app = built.app;
    const routes = app.withTypeProvider<ZodTypeProvider>();
    routes.post("/test/sign-in", { schema: { body: z.looseObject({}) } }, (request, reply) => {
      void reply.header("set-cookie", SECRETS.cookie);
      // What a careless log call might pass: the headers and the body, as they came.
      request.log.info({ headers: request.headers, body: request.body }, "careless log call");
      request.log.info({ req: { headers: request.headers }, res: { headers: reply.getHeaders() } }, "raw");
      request.log.info(BODY, "top-level fields");
      return { ok: true };
    });
    routes.post("/test/throws", () => {
      throw new Error("handler failed");
    });

    const signIn = await app.inject({
      method: "POST",
      url: `/test/sign-in?bl=${SECRETS.query}`,
      headers: HEADERS,
      payload: BODY,
    });
    expect(signIn.statusCode).toBe(200);
    // A failure, a refused body and an unknown route log no more than a success does.
    await app.inject({
      method: "POST",
      url: `/test/throws?bl=${SECRETS.query}`,
      headers: HEADERS,
      payload: BODY,
    });
    await app.inject({
      method: "POST",
      url: "/test/sign-in",
      headers: HEADERS,
      payload: `{"password":"${SECRETS.password}"`,
    });
    await app.inject({ method: "POST", url: `/nope/${SECRETS.query}`, headers: HEADERS, payload: BODY });

    expect(built.logs.lines.length).toBeGreaterThan(6);
    expectNoSecret(built.logs.text);

    // Every line is JSON and carries the request ID.
    const records = built.logs.records();
    for (const record of records) expect(record.requestId, JSON.stringify(record)).toBeTruthy();

    // The careless calls were logged, with the values replaced.
    const careless = records.find((record) => record.msg === "careless log call") as {
      headers: Record<string, string>;
      body: Record<string, string>;
    };
    expect(careless.headers.authorization).toBe(REDACTED);
    expect(careless.headers.cookie).toBe(REDACTED);
    expect(careless.headers["x-csrf-token"]).toBe(REDACTED);
    expect(careless.body).toEqual({ password: REDACTED, apiKey: REDACTED, blNumber: REDACTED });
    expect(records.find((record) => record.msg === "top-level fields")).toMatchObject({
      password: REDACTED,
      apiKey: REDACTED,
      blNumber: REDACTED,
    });
  });

  it("writes one line per request: route pattern, method, status and duration, and no more", async () => {
    const built = await testApp();
    app = built.app;
    app.get("/test/titles/:id", () => ({ ok: true }));

    await app.inject({ method: "GET", url: `/test/titles/abc?bl=${SECRETS.query}`, headers: HEADERS });
    await app.inject({ method: "GET", url: `/nope/${SECRETS.query}` });

    const [found, missing] = built.logs.records().filter((record) => record.msg === "request completed");
    expect(Object.keys(found ?? {}).sort()).toEqual(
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
      ].sort(),
    );
    expect(found).toMatchObject({ route: "/test/titles/:id", method: "GET", statusCode: 200, level: 30 });
    expect(typeof found?.durationMs).toBe("number");
    // No route matched: the address is not logged at all.
    expect(missing).toMatchObject({ method: "GET", statusCode: 404 });
    expect(missing).not.toHaveProperty("route");
    expectNoSecret(built.logs.text);
  });

  it("redacts every sensitive field name, at the top level and one level down", async () => {
    const built = await testApp();
    app = built.app;
    const marker = "fake-value-that-must-not-be-logged";
    for (const key of SENSITIVE_KEYS) app.log.info({ [key]: marker, nested: { [key]: marker } }, key);

    expect(built.logs.lines.length).toBe(SENSITIVE_KEYS.length);
    expect(built.logs.text).not.toContain(marker);
    for (const record of built.logs.records()) {
      const key = String(record.msg);
      expect(record[key], key).toBe(REDACTED);
      expect((record.nested as Record<string, unknown>)[key], key).toBe(REDACTED);
    }
  });

  it("keeps every path the design names in the redaction list", () => {
    for (const path of [
      "req.headers.authorization",
      "req.headers.cookie",
      'req.headers["x-csrf-token"]',
      'res.headers["set-cookie"]',
      "*.password",
      "*.token",
      "*.apiKey",
      "*.secret",
      "*.seed",
      "*.mnemonic",
      "*.privateKey",
      "*.skey",
      "*.pepper",
      "*.blSalt",
      "*.docSalt",
      "*.content",
      "*.pdf",
      // Custody (#16): the keys it holds and the keys that wrap them.
      "*.masterKey",
      "*.dataKey",
      "*.dek",
      "masterKey",
      "dataKey",
      "seed",
      "privateKey",
    ])
      expect(REDACT_PATHS, path).toContain(path);
  });

  it("respects the configured level", async () => {
    const built = await testApp({ env: { LOG_LEVEL: "warn" } });
    app = built.app;
    await app.inject({ method: "GET", url: "/v1/ping" });
    expect(built.logs.lines).toEqual([]);
  });
});
