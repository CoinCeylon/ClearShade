import argon2 from "argon2";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { hashPassword, needsRehash, verifyPassword } from "../src/auth/passwords.js";
import { seedOfficer } from "../src/auth/seed.js";
import { sessionCookieName, sessionCookieOptions, SESSION_HOURS } from "../src/auth/sessions.js";
import { createAudit } from "../src/audit.js";
import { SIGN_IN_LIMITS } from "../src/routes/auth.js";
import { createScrubber } from "../src/scrubber.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { expectProblem, testApp, type TestApp } from "./helpers.js";

/** TEST VALUES: an officer and a password that exist only in the throwaway database. */
const EMAIL = "officer@bank-a.clearshade.test";
const PASSWORD = "test-only-officer-password";

type Injected = Awaited<ReturnType<TestApp["app"]["inject"]>>;

/** The session cookie a response sets, as `name=value`, and its attributes. */
function cookieOf(response: Injected): { pair: string; name: string; value: string; attributes: string[] } {
  const header = response.headers["set-cookie"];
  const text = Array.isArray(header) ? header.join("\n") : String(header);
  const [pair = "", ...attributes] = text.split(";").map((part) => part.trim());
  const [name = "", value = ""] = pair.split("=");
  return { pair, name, value, attributes };
}

describe("argon2id", () => {
  it("hashes with argon2id at the parameters set here, with a new salt every time", async () => {
    const first = await hashPassword(PASSWORD);
    const second = await hashPassword(PASSWORD);
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(first).not.toBe(second);
    expect(first).not.toContain(PASSWORD);
    await expect(verifyPassword(first, PASSWORD)).resolves.toBe(true);
    await expect(verifyPassword(first, `${PASSWORD}x`)).resolves.toBe(false);
    expect(needsRehash(first)).toBe(false);
    expect(needsRehash("$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA")).toBe(true);
  });

  it("does not verify the right password against an argon2i or argon2d hash of it", async () => {
    for (const type of [argon2.argon2i, argon2.argon2d] as const) {
      const weaker = await argon2.hash(PASSWORD, { type, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
      // The hash is a true hash of this password; it is refused for its kind alone.
      await expect(argon2.verify(weaker, PASSWORD)).resolves.toBe(true);
      await expect(verifyPassword(weaker, PASSWORD)).resolves.toBe(false);
    }
  });

  it("verifies nothing that is not argon2id, and never throws", async () => {
    for (const hash of [
      "$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
      "$argon2d$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
      "$2b$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz012345",
      PASSWORD,
      "",
      "$argon2id$broken",
    ])
      await expect(verifyPassword(hash, PASSWORD)).resolves.toBe(false);
  });
});

describe("the session cookie", () => {
  it("has one name per bank", () => {
    expect(sessionCookieName("bank-a", false)).toBe("cs_bank_a_session");
    expect(sessionCookieName("bank-b", false)).toBe("cs_bank_b_session");
    expect(sessionCookieName("bank-c", false)).toBe("cs_bank_c_session");
  });

  it("is httpOnly, SameSite=Strict and host-only; in production also Secure with the __Host- prefix", () => {
    expect(sessionCookieOptions(false)).toEqual({
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: false,
      maxAge: SESSION_HOURS * 3600,
    });
    expect(sessionCookieOptions(true)).toMatchObject({
      httpOnly: true,
      sameSite: "strict",
      path: "/",
      secure: true,
    });
    expect("domain" in sessionCookieOptions(true)).toBe(false);
    expect(sessionCookieName("bank-a", true)).toBe("__Host-cs_bank_a_session");
  });
});

describeWithDatabase("officer_sign_in_with_argon2id", () => {
  let database: TestDatabase;
  let current: TestApp | undefined;
  let verifications: number;

  const testDatabase = useTestDatabase("auth");
  beforeAll(async () => {
    database = testDatabase();
    const audit = createAudit(database.db, createScrubber());
    await seedOfficer(
      { db: database.db, audit },
      { email: EMAIL, name: "Bank A officer", role: "approver" },
      () => PASSWORD,
    );
    await seedOfficer(
      { db: database.db, audit },
      { email: "disabled@bank-a.clearshade.test", name: "Gone", role: "officer" },
      () => PASSWORD,
    );
    await database.pool.query(
      "update officers set disabled_at = now() where email = 'disabled@bank-a.clearshade.test'",
    );
  });
  afterEach(async () => {
    await current?.app.close();
    current = undefined;
  });

  /**
   * An app on the test database. Each has its own sign-in counters, and counts verifications.
   * `quick` replaces argon2 with a plain comparison, for the tests that are about the attempt
   * limits and make dozens of attempts: they do not need 19 MiB of hashing for each one.
   */
  async function node(
    options: { env?: Record<string, string>; now?: () => number; quick?: boolean } = {},
  ): Promise<TestApp> {
    verifications = 0;
    current = await testApp({
      db: database.db,
      ...(options.env ? { env: options.env } : {}),
      deps: {
        auth: {
          verifyPassword: (hash, password) => {
            verifications += 1;
            return options.quick
              ? Promise.resolve(hash.startsWith("$argon2id$") && password === PASSWORD)
              : verifyPassword(hash, password);
          },
          ...(options.now ? { now: options.now } : {}),
        },
      },
    });
    return current;
  }

  const signIn = (
    app: TestApp["app"],
    email: string,
    password: string,
    headers: Record<string, string> = {},
  ) => app.inject({ method: "POST", url: "/api/auth/sign-in", payload: { email, password }, headers });

  const auditCount = async (action: string) =>
    Number(
      (
        await database.pool.query<{ n: string }>("select count(*) as n from audit_log where action = $1", [
          action,
        ])
      ).rows[0]?.n,
    );

  it("stores the seeded officer's password as an argon2id hash and nothing else", async () => {
    const rows = await database.pool.query<{ password_hash: string }>(
      "select password_hash from officers where email = $1",
      [EMAIL],
    );
    expect(rows.rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    const everything = await database.pool.query<{ row: string }>(
      "select row_to_json(officers)::text as row from officers",
    );
    expect(everything.rows.map((row) => row.row).join("\n")).not.toContain(PASSWORD);
  });

  it("signs an officer in, sets the cookie, and answers /api/me with it", async () => {
    const { app } = await node();

    const response = await signIn(app, EMAIL, PASSWORD);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ officer: Record<string, string>; csrfToken: string }>();
    expect(body.officer).toEqual({
      id: expect.any(String) as string,
      name: "Bank A officer",
      email: EMAIL,
      role: "approver",
    });
    expect(body.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.headers["cache-control"]).toBe("no-store");

    const cookie = cookieOf(response);
    expect(cookie.name).toBe("cs_bank_a_session");
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.attributes).toEqual(
      expect.arrayContaining(["HttpOnly", "SameSite=Strict", "Path=/", `Max-Age=${SESSION_HOURS * 3600}`]),
    );
    // Host-only: no Domain attribute, so the cookie is sent to this exact host and no other.
    expect(cookie.attributes.some((attribute) => attribute.toLowerCase().startsWith("domain"))).toBe(false);
    // The token is the cookie's alone: it is not in the body.
    expect(response.body).not.toContain(cookie.value);

    const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: cookie.pair } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual(body);
    expect(me.headers["cache-control"]).toBe("no-store");
  });

  it("takes the email in any case", async () => {
    const { app } = await node();
    expect((await signIn(app, "Officer@Bank-A.ClearShade.Test", PASSWORD)).statusCode).toBe(200);
  });

  it("keeps a keyed hash of the token, never the token", async () => {
    const { app } = await node();
    const cookie = cookieOf(await signIn(app, EMAIL, PASSWORD));

    const sessions = await database.pool.query<{ row: string; token_hash: Buffer }>(
      "select row_to_json(officer_sessions)::text as row, token_hash from officer_sessions",
    );
    expect(sessions.rows.length).toBeGreaterThan(0);
    for (const row of sessions.rows) {
      expect(row.row).not.toContain(cookie.value);
      expect(row.token_hash).toHaveLength(32);
      expect(row.token_hash.toString("base64url")).not.toBe(cookie.value);
    }
  });

  it("uses the Secure, __Host- cookie in production", async () => {
    const { app } = await node({ env: { NODE_ENV: "production" } });
    const cookie = cookieOf(await signIn(app, EMAIL, PASSWORD));
    expect(cookie.name).toBe("__Host-cs_bank_a_session");
    expect(cookie.attributes).toEqual(
      expect.arrayContaining(["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]),
    );
    expect(cookie.attributes.some((attribute) => attribute.toLowerCase().startsWith("domain"))).toBe(false);
  });

  it("answers /api/me with 401 without a session, or with a cookie that is not one", async () => {
    const { app } = await node();
    expectProblem(await app.inject({ method: "GET", url: "/api/me" }), 401, "unauthenticated");
    for (const value of ["", "x".repeat(43), "not-a-token", "A".repeat(500)])
      expectProblem(
        await app.inject({
          method: "GET",
          url: "/api/me",
          headers: { cookie: `cs_bank_a_session=${value}` },
        }),
        401,
        "unauthenticated",
      );
  });

  it("does not take another bank's cookie name", async () => {
    const { app } = await node();
    const cookie = cookieOf(await signIn(app, EMAIL, PASSWORD));
    expectProblem(
      await app.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: `cs_bank_b_session=${cookie.value}` },
      }),
      401,
      "unauthenticated",
    );
  });

  it("gives the same answer, and does the same work, for an unknown email as for a wrong password", async () => {
    const { app } = await node();
    const failures = await auditCount("officer.sign_in_failed");

    const wrong = await signIn(app, EMAIL, "not-the-password");
    const afterWrong = verifications;
    const unknown = await signIn(app, "nobody@bank-a.clearshade.test", "not-the-password");
    const afterUnknown = verifications;
    const disabled = await signIn(app, "disabled@bank-a.clearshade.test", PASSWORD);

    // One argon2id verification each: an unknown email is verified against a stand-in hash.
    expect(afterWrong).toBe(1);
    expect(afterUnknown).toBe(2);
    expect(verifications).toBe(3);
    // One audit row each.
    expect(await auditCount("officer.sign_in_failed")).toBe(failures + 3);

    const problems = [wrong, unknown, disabled].map((response) =>
      expectProblem(response, 401, "unauthenticated"),
    );
    const sameForAll = problems.map(({ requestId, ...rest }) => {
      expect(requestId).toBeTruthy();
      return rest;
    });
    expect(sameForAll[1]).toEqual(sameForAll[0]);
    expect(sameForAll[2]).toEqual(sameForAll[0]);
    expect(problems[0]?.detail).toBe("The email or the password is not right.");
    for (const response of [wrong, unknown, disabled]) expect(response.headers["set-cookie"]).toBeUndefined();
    // Same headers too, apart from the request ID and the length.
    const names = (response: Injected) => Object.keys(response.headers).sort();
    expect(names(unknown)).toEqual(names(wrong));
  });

  it("verifies an unknown email against a real argon2id hash of the same cost", async () => {
    const seen: string[] = [];
    current = await testApp({
      db: database.db,
      deps: {
        auth: {
          verifyPassword: (hash, password) => {
            seen.push(hash);
            return verifyPassword(hash, password);
          },
        },
      },
    });
    await signIn(current.app, "nobody@bank-a.clearshade.test", "whatever-password");
    await signIn(current.app, EMAIL, "whatever-password");
    expect(seen).toHaveLength(2);
    for (const hash of seen) expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("does not sign in with the stand-in password", async () => {
    const { app } = await node();
    expectProblem(
      await signIn(app, "nobody@bank-a.clearshade.test", "no officer has this password"),
      401,
      "unauthenticated",
    );
  });

  it("writes an audit row for a sign-in, with the officer and no password", async () => {
    const { app } = await node();
    const before = await auditCount("officer.sign_in");
    await signIn(app, EMAIL, PASSWORD, { "x-request-id": "req-signin-0001" });
    expect(await auditCount("officer.sign_in")).toBe(before + 1);
    const row = await database.pool.query<{ row: string; request_id: string }>(
      "select row_to_json(audit_log)::text as row, request_id from audit_log where action = 'officer.sign_in' order by id desc limit 1",
    );
    expect(row.rows[0]?.request_id).toBe("req-signin-0001");
    const all = await database.pool.query<{ row: string }>(
      "select row_to_json(audit_log)::text as row from audit_log",
    );
    expect(all.rows.map((entry) => entry.row).join("\n")).not.toContain(PASSWORD);
  });

  it("refuses a body that is not exactly an email and a password", async () => {
    const { app } = await node();
    const post = (payload: unknown) =>
      app.inject({ method: "POST", url: "/api/auth/sign-in", payload: payload as object });
    for (const payload of [
      {},
      { email: EMAIL },
      { password: PASSWORD },
      { email: "not-an-email", password: PASSWORD },
      { email: EMAIL, password: "" },
      { email: EMAIL, password: "x".repeat(257) },
      { email: EMAIL, password: PASSWORD, role: "approver" },
      { email: [EMAIL], password: PASSWORD },
    ])
      expectProblem(await post(payload), 400, "validation-error");
    // None of them reached the password check.
    expect(verifications).toBe(0);
  });

  it("limits attempts on one email, and says when to try again", async () => {
    let clock = 1_000_000;
    const { app } = await node({ now: () => clock, quick: true });
    const email = "limited@bank-a.clearshade.test";

    for (let attempt = 1; attempt <= SIGN_IN_LIMITS.perEmail.limit; attempt += 1)
      expectProblem(await signIn(app, email, "wrong-password"), 401, "unauthenticated");
    const limited = await signIn(app, email, "wrong-password");

    expectProblem(limited, 429, "rate-limited");
    expect(limited.headers["retry-after"]).toBe(String(SIGN_IN_LIMITS.perEmail.windowMs / 1000));
    // The limited attempt did no password work at all.
    expect(verifications).toBe(SIGN_IN_LIMITS.perEmail.limit);
    // The same email in another case is the same email.
    expectProblem(await signIn(app, "Limited@Bank-A.ClearShade.Test", "wrong-password"), 429, "rate-limited");
    // Another email is not affected.
    expectProblem(
      await signIn(app, "other@bank-a.clearshade.test", "wrong-password"),
      401,
      "unauthenticated",
    );

    // After the window the email may try again.
    clock += SIGN_IN_LIMITS.perEmail.windowMs;
    expectProblem(await signIn(app, email, "wrong-password"), 401, "unauthenticated");
  });

  it("limits the right password too, once the email is over its limit", async () => {
    const { app } = await node({ quick: true });
    for (let attempt = 1; attempt <= SIGN_IN_LIMITS.perEmail.limit; attempt += 1)
      await signIn(app, EMAIL, "wrong-password");
    expectProblem(await signIn(app, EMAIL, PASSWORD), 429, "rate-limited");
  });

  it("forgets an email's failures when it signs in", async () => {
    const { app } = await node({ quick: true });
    for (let round = 0; round < 3; round += 1) {
      for (let attempt = 1; attempt < SIGN_IN_LIMITS.perEmail.limit; attempt += 1)
        expectProblem(await signIn(app, EMAIL, "wrong-password"), 401, "unauthenticated");
      expect((await signIn(app, EMAIL, PASSWORD)).statusCode).toBe(200);
    }
  });

  it("limits attempts from one address, whatever emails it tries", async () => {
    let clock = 5_000_000;
    const { app } = await node({ now: () => clock, quick: true });
    for (let attempt = 1; attempt <= SIGN_IN_LIMITS.perAddress.limit; attempt += 1)
      expectProblem(
        await signIn(app, `user${attempt}@bank-a.clearshade.test`, "wrong-password"),
        401,
        "unauthenticated",
      );

    const limited = await signIn(app, "one-more@bank-a.clearshade.test", "wrong-password");

    expectProblem(limited, 429, "rate-limited");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(verifications).toBe(SIGN_IN_LIMITS.perAddress.limit);
    // An address over its limit does not use up an officer's own attempts: when the address may
    // try again, the officer's email, whose window is longer, has none counted against it.
    for (let attempt = 0; attempt < SIGN_IN_LIMITS.perEmail.limit + 2; attempt += 1)
      expectProblem(await signIn(app, EMAIL, "wrong-password"), 429, "rate-limited");
    expect(SIGN_IN_LIMITS.perAddress.windowMs).toBeLessThan(SIGN_IN_LIMITS.perEmail.windowMs);
    clock += SIGN_IN_LIMITS.perAddress.windowMs;
    expect((await signIn(app, EMAIL, PASSWORD)).statusCode).toBe(200);
  });

  it("ends the session at sign-out", async () => {
    const { app } = await node();
    const signedIn = await signIn(app, EMAIL, PASSWORD);
    const cookie = cookieOf(signedIn);
    const { csrfToken } = signedIn.json<{ csrfToken: string }>();
    const before = await auditCount("officer.sign_out");

    // Without the session's CSRF token, or with another one, nobody is signed out (#39).
    for (const headers of [{ cookie: cookie.pair }, { cookie: cookie.pair, "x-csrf-token": "A".repeat(43) }])
      expectProblem(
        await app.inject({ method: "POST", url: "/api/auth/sign-out", headers }),
        403,
        "csrf-failed",
      );
    expect(
      (await app.inject({ method: "GET", url: "/api/me", headers: { cookie: cookie.pair } })).statusCode,
    ).toBe(200);
    expect(await auditCount("officer.sign_out")).toBe(before);

    const out = await app.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { cookie: cookie.pair, "x-csrf-token": csrfToken },
    });

    expect(out.statusCode).toBe(204);
    const cleared = cookieOf(out);
    expect(cleared.name).toBe("cs_bank_a_session");
    expect(cleared.value).toBe("");
    expect(cleared.attributes).toEqual(
      expect.arrayContaining(["Max-Age=0", "HttpOnly", "SameSite=Strict", "Path=/"]),
    );
    expect(await auditCount("officer.sign_out")).toBe(before + 1);
    // The cookie a browser might still hold is worth nothing now.
    expectProblem(
      await app.inject({ method: "GET", url: "/api/me", headers: { cookie: cookie.pair } }),
      401,
      "unauthenticated",
    );
    // Signing out twice, or with no session, is not an error and writes no audit row.
    expect(
      (await app.inject({ method: "POST", url: "/api/auth/sign-out", headers: { cookie: cookie.pair } }))
        .statusCode,
    ).toBe(204);
    expect((await app.inject({ method: "POST", url: "/api/auth/sign-out" })).statusCode).toBe(204);
    expect(await auditCount("officer.sign_out")).toBe(before + 1);
  });

  it("ends a session after its hours, and when its officer is disabled", async () => {
    const { app } = await node();
    const expiring = cookieOf(await signIn(app, EMAIL, PASSWORD));
    const session = await database.pool.query<{ hours: string }>(
      "select extract(epoch from (expires_at - created_at)) / 3600 as hours from officer_sessions order by created_at desc limit 1",
    );
    expect(Math.round(Number(session.rows[0]?.hours))).toBe(SESSION_HOURS);

    await database.pool.query("update officer_sessions set expires_at = now() - interval '1 second'");
    expectProblem(
      await app.inject({ method: "GET", url: "/api/me", headers: { cookie: expiring.pair } }),
      401,
      "unauthenticated",
    );

    await seedOfficer(
      { db: database.db, audit: createAudit(database.db, createScrubber()) },
      { email: "leaving@bank-a.clearshade.test", name: "Leaving", role: "officer" },
      () => PASSWORD,
    );
    const leaving = cookieOf(await signIn(app, "leaving@bank-a.clearshade.test", PASSWORD));
    expect(
      (await app.inject({ method: "GET", url: "/api/me", headers: { cookie: leaving.pair } })).statusCode,
    ).toBe(200);
    await database.pool.query(
      "update officers set disabled_at = now() where email = 'leaving@bank-a.clearshade.test'",
    );
    expectProblem(
      await app.inject({ method: "GET", url: "/api/me", headers: { cookie: leaving.pair } }),
      401,
      "unauthenticated",
    );
  });

  it("serves the bank's name and theme at /api/config before anyone signs in", async () => {
    const { app } = await node();
    const response = await app.inject({ method: "GET", url: "/api/config" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      bankId: "bank-a",
      displayName: "Bank A (Colombo)",
      theme: "bank-a",
      roles: ["lender"],
    });
    expect(response.headers["cache-control"]).toBe("no-store");
  });
});
