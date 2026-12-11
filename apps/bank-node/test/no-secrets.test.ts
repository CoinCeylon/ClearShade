/*
 * responses_and_logs_never_contain_secrets (#30): the node is loaded with the test secrets,
 * driven through every route and through routes that fail on purpose with a secret in the
 * error, and then every response, every log line and every audit row is searched for each
 * secret in each form it could take.
 */
import { inspect } from "node:util";

import type { InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAudit } from "../src/audit.js";
import { seedOfficer } from "../src/auth/seed.js";
import { ProblemError } from "../src/http/errors.js";
import { createKeyManager } from "../src/keys/key-manager.js";
import { REDACTED, SENSITIVE_KEYS } from "../src/logging.js";
import { createScrubber, SCRUBBED } from "../src/scrubber.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import {
  passingReadiness,
  secretForms,
  testApp,
  TEST_SECRETS,
  TEST_SESSION_SECRET,
  type TestApp,
} from "./helpers.js";
import { buildTestTx } from "./tx.js";

/** TEST VALUES: a claim secret and a nonce as a saga would hold them (#31). */
const CLAIM_SECRET = Buffer.alloc(32, 0x5c);
const NONCE = Buffer.alloc(32, 0x6d);
const PASSWORD = "test-only-officer-password";
const EMAIL = "officer@bank-a.clearshade.test";

/** Every secret of the node under test, in every form. */
const ALL_FORMS = [
  ...secretForms(),
  ...[CLAIM_SECRET, NONCE].flatMap((bytes) => [
    bytes.toString("hex"),
    bytes.toString("hex").toUpperCase(),
    bytes.toString("base64"),
    bytes.toString("base64url"),
  ]),
  TEST_SESSION_SECRET,
];

type Seen = { url: string; status: number; headers: string; body: string };

describeWithDatabase("responses_and_logs_never_contain_secrets", () => {
  let database: TestDatabase;
  let node: TestApp;
  const seen: Seen[] = [];

  /** Sends a request and keeps everything that came back. */
  async function send(options: InjectOptions & { url: string }) {
    const response = await node.app.inject(options);
    seen.push({
      url: options.url,
      status: response.statusCode,
      headers: JSON.stringify(response.headers),
      body: response.body,
    });
    return response;
  }

  const testDatabase = useTestDatabase("leaks");
  beforeAll(async () => {
    database = testDatabase();
    const readiness = passingReadiness();
    // A dependency that fails with the worst possible error: one that quotes secrets.
    readiness.checks.proofServer = () =>
      Promise.reject(
        Object.assign(
          new Error(`proof failed for member ${TEST_SECRETS.memberSecret} seed ${TEST_SECRETS.walletSeed}`),
          {
            code: "ECONNREFUSED",
          },
        ),
      );
    node = await testApp({ db: database.db, deps: { readiness } });
    node.scrubber.addBytes(CLAIM_SECRET);
    node.scrubber.addBytes(NONCE);
    const values = node.secrets.reveal();

    // Routes that do what no route may do, in every way a secret could get out.
    const { app } = node;
    // Every route under /api says who may call it (#39); these are open to anyone.
    const OPEN = { config: { access: "public" } } as const;
    app.get("/api/test/throws", OPEN, () => {
      throw new Error(
        `could not sign with root ${TEST_SECRETS.oneTimeRoot} and pepper ${TEST_SECRETS.pepper}`,
      );
    });
    app.get("/api/test/throws-problem", OPEN, () => {
      throw new ProblemError("conflict", {
        detail: `claim secret ${CLAIM_SECRET.toString("hex")} is in use`,
      });
    });
    app.get("/api/test/throws-cause", OPEN, () => {
      throw new Error("wrapper", { cause: new Error(`inner ${TEST_SECRETS.platformApiKey}`) });
    });
    app.get("/api/test/returns", OPEN, () => ({
      ok: true,
      leaked: Buffer.from(values.pepper).toString("base64"),
    }));
    app.get("/api/test/returns-text", OPEN, (_request, reply) =>
      reply.type("text/plain").send(`nonce=${NONCE.toString("hex").toUpperCase()}`),
    );
    app.get("/api/test/returns-buffer", OPEN, (_request, reply) =>
      reply.type("application/octet-stream").send(Buffer.from(`seed ${TEST_SECRETS.walletSeed}`)),
    );
    app.get("/api/test/header", OPEN, (_request, reply) =>
      reply.header("x-debug", TEST_SECRETS.privateStatePassword).send({ ok: true }),
    );
    app.get("/api/test/logs", OPEN, (request) => {
      // By field name, by an unlisted name, nested, inside a message, and the whole object.
      request.log.info({ seed: values.walletSeed, memberSecret: values.memberSecret }, "named fields");
      request.log.info(
        { anything: values.walletSeed, deep: { deeper: { value: values.platformApiKey } } },
        "unlisted",
      );
      request.log.info(`message with ${Buffer.from(values.oneTimeRoot).toString("hex")}`);
      request.log.warn({ err: new Error(`failed with ${NONCE.toString("base64url")}`) }, "an error");
      request.log.info(
        { secrets: node.secrets, text: inspect(node.secrets), json: JSON.stringify(node.secrets) },
        "object",
      );
      request.log.info({ sessionSecret: node.config.sessionSecret.toString("base64") }, "session secret");
      request.log.info(
        { amount: "1000000.00", clientRef: "client-9", terms: { rate: 9 }, blNumber: "BL-123" },
        "loan",
      );
      return { ok: true };
    });
  });

  afterAll(async () => {
    await node.app.close();
  });

  // The next three tests drive the node; the ones after them search what it sent and wrote.

  it("creates an officer, allocates a one-time key and signs with it", async () => {
    const audit = createAudit(database.db, node.scrubber);
    await seedOfficer(
      { db: database.db, audit },
      { email: EMAIL, name: "Officer", role: "approver" },
      () => PASSWORD,
    );
    const keys = createKeyManager({ bankId: "bank-a", secrets: node.secrets, db: database.db, audit });
    const key = await keys.allocateOneTimeKey("pledge", null);
    await expect(keys.signWithOneTimeKey(key.accountIndex, await buildTestTx(key.keyHash))).resolves.toMatch(
      /^a100/,
    );
  });

  it("answers every real route, on its good path and on its bad ones", async () => {
    await send({ method: "GET", url: "/healthz" });
    await send({ method: "GET", url: "/readyz" });
    await send({ method: "GET", url: "/api/config" });
    await send({ method: "GET", url: "/api/me" });
    const signedIn = await send({
      method: "POST",
      url: "/api/auth/sign-in",
      payload: { email: EMAIL, password: PASSWORD },
    });
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0] ?? "";
    await send({ method: "GET", url: "/api/me", headers: { cookie } });
    await send({
      method: "POST",
      url: "/api/auth/sign-in",
      payload: { email: EMAIL, password: TEST_SECRETS.walletSeed },
    });
    await send({
      method: "POST",
      url: "/api/auth/sign-in",
      payload: { email: "x", password: TEST_SECRETS.pepper },
    });
    await send({
      method: "POST",
      url: "/api/auth/sign-in",
      payload: `{"email": "${EMAIL}", "password": "${TEST_SECRETS.memberSecret}"`,
      headers: { "content-type": "application/json" },
    });
    await send({ method: "POST", url: "/api/auth/sign-out", headers: { cookie } });
    await send({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie, "x-csrf-token": signedIn.json<{ csrfToken: string }>().csrfToken },
    });
    await send({ method: "GET", url: `/api/nothing-here?seed=${TEST_SECRETS.walletSeed}` });
    await send({ method: "GET", url: `/api/%E0%A4%A?x=${TEST_SECRETS.pepper}` });
    await send({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `cs_bank_a_session=${TEST_SECRETS.platformApiKey}` },
    });
    expect(signedIn.statusCode).toBe(200);
  });

  it("answers the routes that fail on purpose with a secret in hand", async () => {
    for (const path of [
      "throws",
      "throws-problem",
      "throws-cause",
      "returns",
      "returns-text",
      "returns-buffer",
      "header",
      "logs",
    ])
      await send({ method: "GET", url: `/api/test/${path}` });
    expect(seen.filter((response) => response.url.startsWith("/api/test/"))).toHaveLength(8);
  });

  it("drove every route, and the ones that fail", () => {
    expect(seen.length).toBeGreaterThanOrEqual(20);
    const statuses = new Set(seen.map((response) => response.status));
    for (const status of [200, 204, 400, 401, 404, 500, 503])
      expect(statuses, String(status)).toContain(status);
  });

  it("sent no secret in any response body or header, on good paths and on error paths", () => {
    for (const response of seen)
      for (const form of ALL_FORMS) {
        expect(response.body.includes(form), `${response.url} body holds a secret`).toBe(false);
        expect(response.headers.includes(form), `${response.url} headers hold a secret`).toBe(false);
      }
  });

  it("wrote no secret in any log line", () => {
    expect(node.logs.lines.length).toBeGreaterThan(20);
    for (const line of node.logs.lines)
      for (const form of ALL_FORMS)
        expect(line.includes(form), `a log line holds a secret: ${line.slice(0, 80)}`).toBe(false);
    // The log did record those lines: the secrets were cut out of them, the lines were not dropped.
    expect(node.logs.text).toContain(SCRUBBED);
    expect(node.logs.text).toContain(REDACTED);
    expect(node.logs.text).toContain("[secrets]");
  });

  it("wrote no loan amount, client reference, terms or bill number in any log line", () => {
    const line = node.logs.records().find((record) => record.msg === "loan");
    expect(line).toMatchObject({
      amount: REDACTED,
      clientRef: REDACTED,
      terms: REDACTED,
      blNumber: REDACTED,
    });
    expect(node.logs.text).not.toContain("1000000.00");
    expect(node.logs.text).not.toContain("client-9");
    expect(node.logs.text).not.toContain("BL-123");
  });

  it("wrote no password, no session token and no request body or raw address in any log line", () => {
    expect(node.logs.text).not.toContain(PASSWORD);
    expect(node.logs.text).not.toContain("nothing-here");
    expect(node.logs.text).not.toContain("?seed=");
    const cookies = seen.flatMap(
      (response) => /cs_bank_a_session=([A-Za-z0-9_-]{43})/.exec(response.headers)?.[1] ?? [],
    );
    expect(cookies.length).toBeGreaterThan(0);
    for (const token of cookies) expect(node.logs.text).not.toContain(token);
  });

  it("wrote no secret in any audit row", async () => {
    const rows = await database.pool.query<{ row: string }>(
      "select row_to_json(audit_log)::text as row from audit_log",
    );
    expect(rows.rows.length).toBeGreaterThanOrEqual(5);
    const actions = await database.pool.query<{ action: string }>(
      "select distinct action from audit_log order by action",
    );
    expect(actions.rows.map((row) => row.action)).toEqual([
      "officer.create",
      "officer.sign_in",
      "officer.sign_in_failed",
      "officer.sign_out",
      "one_time_key.allocate",
      "one_time_key.sign",
    ]);
    for (const { row } of rows.rows) {
      for (const form of ALL_FORMS) expect(row.includes(form), "an audit row holds a secret").toBe(false);
      expect(row).not.toContain(PASSWORD);
    }
  });

  it("withheld the responses that held a secret, as a 500 with nothing in it", () => {
    for (const path of ["returns", "returns-text", "returns-buffer"]) {
      const response = seen.find((entry) => entry.url === `/api/test/${path}`);
      expect(response?.status, path).toBe(500);
      expect(JSON.parse(response?.body ?? "{}")).toMatchObject({
        title: "Internal error",
        status: 500,
        instance: `/api/test/${path}`,
      });
    }
    const withheld = node.logs
      .records()
      .filter((record) => record.msg === "a response held secret material and was withheld");
    expect(withheld.map((record) => record.route).sort()).toEqual([
      "/api/test/returns",
      "/api/test/returns-buffer",
      "/api/test/returns-text",
      "/api/test/throws-problem",
    ]);
  });

  it("removed the header that held a secret, and kept the response", () => {
    const response = seen.find((entry) => entry.url === "/api/test/header");
    expect(response?.status).toBe(200);
    expect(response?.headers).not.toContain("x-debug");
    expect(
      node.logs
        .records()
        .some((record) => record.msg === "a response header held secret material and was removed"),
    ).toBe(true);
  });

  it("answers an unexpected error with fixed text, whatever the error said", () => {
    for (const path of ["throws", "throws-cause"]) {
      const response = seen.find((entry) => entry.url === `/api/test/${path}`);
      expect(response?.status).toBe(500);
      expect((JSON.parse(response?.body ?? "{}") as { detail?: string }).detail).toBe(
        "The bank node failed to handle the request. Quote the request ID when reporting it.",
      );
    }
  });

  it("still lets the session cookie through: it is the caller's own credential", () => {
    const signIn = seen.find((entry) => entry.url === "/api/auth/sign-in" && entry.status === 200);
    expect(signIn?.headers).toMatch(/cs_bank_a_session=[A-Za-z0-9_-]{43}/);
  });

  it("redacts every sensitive field name, at the top level and one level down", async () => {
    const quiet = await testApp();
    const fields = Object.fromEntries(SENSITIVE_KEYS.map((name) => [name, `value-of-${name}`]));
    quiet.app.log.info(fields, "top");
    quiet.app.log.info({ wrapper: fields }, "nested");
    const records = quiet.logs.records();
    for (const name of SENSITIVE_KEYS) {
      expect(records[0]?.[name], name).toBe(REDACTED);
      expect((records[1]?.wrapper as Record<string, unknown>)[name], name).toBe(REDACTED);
    }
    expect(quiet.logs.text).not.toContain("value-of-");
    await quiet.app.close();
  });
});

describe("the scrubber", () => {
  it("cuts a secret out in hex of either case, base64 and base64url", () => {
    const scrubber = createScrubber();
    const bytes = Buffer.from("fb".repeat(16) + "3e".repeat(16), "hex");
    scrubber.addBytes(bytes);
    for (const form of [
      bytes.toString("hex"),
      bytes.toString("hex").toUpperCase(),
      bytes.toString("base64"),
      bytes.toString("base64url"),
    ]) {
      expect(scrubber.holds(`x${form}y`)).toBe(true);
      expect(scrubber.scrub(`x${form}y ${form}`)).toBe(`x${SCRUBBED}y ${SCRUBBED}`);
    }
    expect(bytes.toString("base64")).not.toBe(bytes.toString("base64url"));
  });

  it("cuts a text secret out as it is and as it appears inside JSON", () => {
    const scrubber = createScrubber();
    const password = 'pass"word\\with-quotes-1';
    scrubber.addText(password);
    expect(scrubber.scrub(`raw ${password}`)).toBe(`raw ${SCRUBBED}`);
    expect(scrubber.scrub(JSON.stringify({ value: password }))).toBe(`{"value":"${SCRUBBED}"}`);
  });

  it("leaves other text alone, and ignores a value too short to be a secret", () => {
    const scrubber = createScrubber();
    scrubber.addText("short");
    scrubber.addBytes(Buffer.from("abcd", "hex"));
    expect(scrubber.holds("a short text with abcd in it")).toBe(false);
    expect(scrubber.scrub("a short text with abcd in it")).toBe("a short text with abcd in it");
    expect(createScrubber().holds(TEST_SECRETS.walletSeed)).toBe(false);
  });
});
