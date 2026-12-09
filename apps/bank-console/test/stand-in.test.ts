// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { buildStandIn, cookieName, STAND_IN_BANKS, type StandInBankId } from "../dev/stand-in.ts";

/*
 * The stand-in is throwaway, but it is where the session contract proposed for #39 is written
 * down, and it is what the acceptance checks of #36 are run against. These tests pin that contract.
 */

const PASSWORD = {
  "bank-a": "fictional-password-a",
  "bank-b": "fictional-password-b",
  "bank-c": "fictional-password-c",
};

let dist: string;
const open: FastifyInstance[] = [];

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "stand-in-dist-"));
  await writeFile(
    join(dist, "index.html"),
    `<!doctype html><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}"><div id="root"></div>`,
  );
});
afterAll(() => rm(dist, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
});

async function nodeOf(bankId: StandInBankId, more: { canonicalHost?: string; now?: () => number } = {}) {
  const app = await buildStandIn({ bankId, password: PASSWORD[bankId], consoleDist: dist, ...more });
  open.push(app);
  return app;
}

const signIn = (app: FastifyInstance, email: string, password: string) =>
  app.inject({ method: "POST", url: "/api/auth/sign-in", payload: { email, password } });

/** The `name=value` of the session cookie in an answer, and the attributes after it. */
function cookieOf(response: { headers: Record<string, unknown> }) {
  const [pair = "", ...attributes] = String(response.headers["set-cookie"])
    .split(";")
    .map((part) => part.trim());
  return { pair, name: pair.split("=")[0], attributes };
}

describe("the stand-in bank node", () => {
  it("signs the bank's own officer in and sets a cookie that script and other sites cannot use", async () => {
    const app = await nodeOf("bank-a");
    const response = await signIn(app, STAND_IN_BANKS["bank-a"].officer.email, PASSWORD["bank-a"]);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ officer: unknown; csrfToken: string }>();
    expect(body.officer).toEqual(STAND_IN_BANKS["bank-a"].officer);
    expect(body.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(body)).not.toContain(PASSWORD["bank-a"]);

    const cookie = cookieOf(response);
    expect(cookie.name).toBe("cs_bank_a_session");
    expect(cookie.attributes).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "SameSite=Strict"]));
    // Host-only: with a Domain attribute the browser would send it to other hosts too.
    expect(cookie.attributes.some((attribute) => /^domain=/i.test(attribute))).toBe(false);

    const session = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: cookie.pair },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toEqual(body);
    expect(session.headers["cache-control"]).toBe("no-store");
  });

  it("gives each bank its own cookie name", () => {
    expect(new Set(["bank-a", "bank-b", "bank-c"].map(cookieName)).size).toBe(3);
  });

  it("answers a wrong email and a wrong password in exactly the same way", async () => {
    const app = await nodeOf("bank-a");
    const email = STAND_IN_BANKS["bank-a"].officer.email;

    const wrongPassword = await signIn(app, email, "not-the-password");
    const wrongEmail = await signIn(app, "nobody@bank-a.example", PASSWORD["bank-a"]);

    for (const response of [wrongPassword, wrongEmail]) {
      expect(response.statusCode).toBe(401);
      expect(response.headers["content-type"]).toContain("application/problem+json");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(wrongEmail.body).toBe(wrongPassword.body);
  });

  it("does not let an officer of Bank A into Bank B's node", async () => {
    const bankA = await nodeOf("bank-a");
    const bankB = await nodeOf("bank-b");
    const officerA = STAND_IN_BANKS["bank-a"].officer.email;

    // Bank A's credentials on Bank B's node.
    expect((await signIn(bankB, officerA, PASSWORD["bank-a"])).statusCode).toBe(401);

    // Bank A's session cookie on Bank B's node, under either name.
    const cookie = cookieOf(await signIn(bankA, officerA, PASSWORD["bank-a"]));
    const value = cookie.pair.split("=")[1];
    for (const sent of [cookie.pair, `${cookieName("bank-b")}=${value}`]) {
      const response = await bankB.inject({
        method: "GET",
        url: "/api/auth/session",
        headers: { cookie: sent },
      });
      expect(response.statusCode).toBe(401);
    }
  });

  it("says nobody is signed in without a cookie, with an unknown one, and after eight hours", async () => {
    let time = 1_800_000_000_000;
    const app = await nodeOf("bank-a", { now: () => time });

    expect((await app.inject({ method: "GET", url: "/api/auth/session" })).statusCode).toBe(401);
    const forged = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: { cookie: `${cookieName("bank-a")}=made-up` },
    });
    expect(forged.statusCode).toBe(401);

    const cookie = cookieOf(await signIn(app, STAND_IN_BANKS["bank-a"].officer.email, PASSWORD["bank-a"]));
    const read = () =>
      app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie: cookie.pair } });
    time += 8 * 60 * 60 * 1000 - 1;
    expect((await read()).statusCode).toBe(200);
    time += 1;
    expect((await read()).statusCode).toBe(401);
  });

  it("signs out only with the CSRF token, and the session is gone afterwards", async () => {
    const app = await nodeOf("bank-a");
    const answer = await signIn(app, STAND_IN_BANKS["bank-a"].officer.email, PASSWORD["bank-a"]);
    const cookie = cookieOf(answer).pair;
    const { csrfToken } = answer.json<{ csrfToken: string }>();
    const signOut = (headers: Record<string, string>) =>
      app.inject({ method: "POST", url: "/api/auth/sign-out", headers: { cookie, ...headers } });

    expect((await signOut({})).statusCode).toBe(403);
    expect((await signOut({ "x-csrf-token": "guessed" })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } })).statusCode,
    ).toBe(200);

    const done = await signOut({ "x-csrf-token": csrfToken });
    expect(done.statusCode).toBe(204);
    expect(cookieOf(done).attributes).toContain("Max-Age=0");
    expect(
      (await app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } })).statusCode,
    ).toBe(401);
  });

  it("stops answering after five wrong attempts in a minute, and says how long to wait", async () => {
    let time = 1_800_000_000_000;
    const app = await nodeOf("bank-a", { now: () => time });
    const email = STAND_IN_BANKS["bank-a"].officer.email;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await signIn(app, email, "wrong")).statusCode).toBe(401);
      time += 1000;
    }
    // Even the right password is not looked at now.
    const blocked = await signIn(app, email, PASSWORD["bank-a"]);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("55");
    expect(blocked.headers["set-cookie"]).toBeUndefined();

    time += 55_000;
    expect((await signIn(app, email, PASSWORD["bank-a"])).statusCode).toBe(200);
  });

  it.each([
    {},
    { email: "officer@bank-a.example" },
    { email: 7, password: "x" },
    { email: "a", password: "b", admin: true },
  ])("refuses a malformed sign-in body: %j", async (payload) => {
    const app = await nodeOf("bank-a");
    const response = await app.inject({ method: "POST", url: "/api/auth/sign-in", payload });
    expect(response.statusCode).toBe(400);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("serves the console and its configuration through the real console host", async () => {
    const app = await nodeOf("bank-c");

    const page = await app.inject({ method: "GET", url: "/claims" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");
    expect(page.body).not.toContain(CSP_NONCE_PLACEHOLDER);

    const config = await app.inject({ method: "GET", url: "/api/config" });
    expect(config.json()).toMatchObject({ bankId: "bank-c", theme: "bank-c", roles: ["importer-bank"] });

    const unknown = await app.inject({ method: "GET", url: "/api/unknown" });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers["content-type"]).toContain("application/problem+json");
  });

  it("answers only on its own host name, so the cookie is never set for plain localhost", async () => {
    const host = "bank-a.localhost:4101";
    const app = await nodeOf("bank-a", { canonicalHost: host });

    for (const other of ["localhost:4101", "127.0.0.1:4101", "bank-b.localhost:4101"]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        headers: { host: other },
        payload: { email: STAND_IN_BANKS["bank-a"].officer.email, password: PASSWORD["bank-a"] },
      });
      expect(response.statusCode).toBe(308);
      expect(response.headers.location).toBe(`http://${host}/api/auth/sign-in`);
      expect(response.headers["set-cookie"]).toBeUndefined();
    }

    const own = await app.inject({ method: "GET", url: "/api/config", headers: { host } });
    expect(own.statusCode).toBe(200);
  });
});
