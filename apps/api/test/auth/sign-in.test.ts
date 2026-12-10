import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { App } from "../../src/app.js";
import { csrfTokenFor } from "../../src/auth/csrf.js";
import { hashSessionToken, SESSION_COOKIE } from "../../src/auth/sessions.js";
import { verifyPassword } from "../../src/auth/password.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  authApp,
  auditRows,
  bearer,
  call,
  EMAIL,
  freshAddress,
  PASSWORD,
  seededDatabase,
  sessionCookie,
  signIn,
  WEB,
  type AuthApp,
  type Seeded,
} from "./harness.js";

const found = await findTestDatabase();

describe.skipIf(!found.ok)("sign-in and sessions", () => {
  let seeded: Seeded;
  let api: AuthApp;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });
  afterEach(async () => {
    await app?.close();
  });
  async function start(env: Record<string, string> = {}) {
    api = await authApp(seeded, { env });
    app = api.app;
  }

  const attempt = (
    payload: unknown,
    headers: Record<string, string> = { origin: WEB },
    address = freshAddress(),
  ) =>
    app.inject({
      method: "POST",
      url: "/v1/auth/sign-in",
      headers,
      payload: payload as object,
      remoteAddress: address,
    });
  const sessionRows = async () =>
    (
      await seeded.database.admin.query<{
        id: string;
        token_hash: string;
        revoked_at: Date | null;
        user_agent: string | null;
      }>("select id, token_hash, revoked_at, user_agent from sessions order by created_at, id")
    ).rows;

  const sessionRow = async (token: string) =>
    (await sessionRows()).find((row) => row.token_hash === hashSessionToken(token));

  it("sign_in_sets_secure_httponly_samesite_cookie", async () => {
    await start(); // COOKIE_SECURE is not set
    const response = await attempt({ email: EMAIL.exporter, password: PASSWORD });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");

    const cookie = sessionCookie(response);
    expect(cookie).toMatchObject({
      name: "cs_session",
      httpOnly: true,
      secure: true,
      sameSite: "Strict",
      path: "/",
    });
    // No Domain: the cookie goes back to this host only.
    expect(cookie?.domain).toBeUndefined();
    expect(cookie?.maxAge).toBe(8 * 60 * 60);
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const raw = String(response.headers["set-cookie"]);
    expect(raw).toMatch(/; HttpOnly/);
    expect(raw).toMatch(/; Secure/);
    expect(raw).toMatch(/; SameSite=Strict/);

    // The database has the SHA-256 of the token, and the token nowhere.
    const token = cookie?.value ?? "";
    expect((await sessionRow(token))?.token_hash).toBe(hashSessionToken(token));
    expect(await dumpEverything(seeded.database.admin)).not.toContain(token);
  });

  it("sends the cookie without Secure only when COOKIE_SECURE=false, which production refuses", async () => {
    await start({ COOKIE_SECURE: "false" });
    const cookie = sessionCookie(await attempt({ email: EMAIL.exporter, password: PASSWORD }));
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Strict" });
    expect(cookie?.secure).toBeUndefined();
  });

  it("reads the session: the user, the organisation, the role and this session's CSRF token", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.carrier);
    expect(signedIn.session).toMatchObject({
      user: { email: EMAIL.carrier, name: "Demo carrier clerk" },
      organisation: { name: "Demo Ocean Line" },
      role: "carrier",
      demoMode: false,
      orgAdmin: true,
    });
    const row = await sessionRow(signedIn.token);
    expect(signedIn.csrf).toBe(csrfTokenFor(Buffer.alloc(32, 1), row?.id ?? ""));
    // The answer holds no token, hash or password.
    const body = JSON.stringify(signedIn.session);
    expect(body).not.toContain(signedIn.token);
    expect(body).not.toMatch(/argon2|passwordHash|tokenHash/);

    const nobody = await call(app, { method: "GET", url: "/v1/auth/session" });
    expectProblem(nobody, 401, "unauthenticated");
  });

  it("sign_in_wrong_password_returns_generic_401", async () => {
    await start();
    const before = (await sessionRows()).length;
    const response = await attempt({ email: EMAIL.exporter, password: "not-the-right-password" });
    const problem = expectProblem(response, 401, "unauthenticated");
    expect(problem.detail).toBe("The email or password is not right.");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect((await sessionRows()).length).toBe(before);
  });

  it("sign_in_unknown_email_same_response", async () => {
    await start();
    await seeded.database.admin.query("update users set disabled_at = now() where email = $1", [
      EMAIL.importer,
    ]);
    try {
      const shape = (response: Awaited<ReturnType<typeof attempt>>) => {
        return {
          status: response.statusCode,
          // Everything but the request ID, which differs for every request.
          body: { ...response.json<Record<string, unknown>>(), requestId: "" },
          headers: Object.keys(response.headers)
            .filter(
              (name) =>
                !name.startsWith("x-ratelimit") && name !== "x-request-id" && name !== "content-length",
            )
            .sort(),
        };
      };
      const wrongPassword = shape(
        await attempt({ email: EMAIL.exporter, password: "not-the-right-password" }),
      );
      const unknownEmail = shape(await attempt({ email: "nobody@demo.clearshade.test", password: PASSWORD }));
      const disabledUser = shape(await attempt({ email: EMAIL.importer, password: PASSWORD }));
      expect(unknownEmail).toEqual(wrongPassword);
      expect(disabledUser).toEqual(wrongPassword);
      expect(wrongPassword.status).toBe(401);
    } finally {
      await seeded.database.admin.query("update users set disabled_at = null where email = $1", [
        EMAIL.importer,
      ]);
    }
  });

  it("does the same work for an unknown email as for a known one: one password check either way", async () => {
    await start();
    const argon2 = (await import("argon2")).default;
    const verify = vi.spyOn(argon2, "verify");
    try {
      for (const email of [EMAIL.exporter, "nobody@demo.clearshade.test"]) {
        verify.mockClear();
        expect((await attempt({ email, password: "not-the-right-password" })).statusCode).toBe(401);
        // Checked against a real argon2id hash both times: the user's, or a made-up one.
        expect(verify, email).toHaveBeenCalledTimes(1);
        expect(String(verify.mock.calls[0]?.[0]), email).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      }
    } finally {
      verify.mockRestore();
    }
  });

  it("finds the user whatever the case of the email they type", async () => {
    await start();
    const response = await attempt({ email: "Exporter@Demo.ClearShade.TEST", password: PASSWORD });
    expect(response.statusCode).toBe(204);
  });

  it("refuses a body that is not an email and a password of 12 to 256 characters", async () => {
    await start();
    for (const [payload, path] of [
      [{ email: EMAIL.exporter, password: "short" }, "password"],
      [{ email: EMAIL.exporter, password: "x".repeat(257) }, "password"],
      [{ email: "not-an-email", password: PASSWORD }, "email"],
      [{ email: EMAIL.exporter }, "password"],
      [{ email: EMAIL.exporter, password: PASSWORD, remember: true }, "body"],
      [{ email: EMAIL.exporter, password: PASSWORD, organisationId: "not-a-uuid" }, "organisationId"],
    ] as const) {
      const problem = expectProblem(await attempt(payload), 400, "validation-error");
      expect(
        problem.errors?.map((entry) => entry.path),
        JSON.stringify(Object.keys(payload)),
      ).toEqual([path]);
    }
  });

  it("refuses a sign-in that does not come from the web app's pages (login CSRF)", async () => {
    await start();
    const payload = { email: EMAIL.exporter, password: PASSWORD };
    const elsewhere: Record<string, string>[] = [
      {},
      { origin: "https://evil.example" },
      { origin: `${WEB}.evil.example` },
      { origin: "null" },
    ];
    for (const headers of elsewhere) {
      const response = await attempt(payload, headers);
      expectProblem(response, 403, "csrf-failed");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("sign_in_rate_limited", async () => {
    await start();
    const address = freshAddress();
    const wrong = { email: EMAIL.admin, password: "not-the-right-password" };
    for (let count = 1; count <= 5; count += 1)
      expect((await attempt(wrong, { origin: WEB }, address)).statusCode, `attempt ${count}`).toBe(401);

    // The sixth in a minute for this email, right password or wrong, is refused before it is checked.
    const sixth = await attempt({ email: EMAIL.admin, password: PASSWORD }, { origin: WEB }, address);
    expectProblem(sixth, 429, "rate-limited");
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Number(sixth.headers["retry-after"])).toBeLessThanOrEqual(60);
    expect(sixth.headers["set-cookie"]).toBeUndefined();
    // The same email in other letters is the same email.
    expectProblem(
      await attempt({ ...wrong, email: EMAIL.admin.toUpperCase() }, { origin: WEB }, address),
      429,
      "rate-limited",
    );

    // Another email from the same address is still served, until the address has made 20 attempts.
    expect(
      (await attempt({ email: EMAIL.carrier, password: PASSWORD }, { origin: WEB }, address)).statusCode,
    ).toBe(204);
    // The same email from another address is not held back by this one.
    expect((await attempt({ email: EMAIL.admin, password: PASSWORD })).statusCode).toBe(204);
  });

  it("limits one address to 20 sign-in attempts a minute, whatever emails it tries", async () => {
    await start();
    const address = freshAddress();
    for (let count = 1; count <= 20; count += 1) {
      const response = await attempt(
        { email: `user${count}@demo.clearshade.test`, password: PASSWORD },
        { origin: WEB },
        address,
      );
      expect(response.statusCode, `attempt ${count}`).toBe(401);
    }
    const next = await attempt(
      { email: "user21@demo.clearshade.test", password: PASSWORD },
      { origin: WEB },
      address,
    );
    expectProblem(next, 429, "rate-limited");
    expect(Number(next.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // Twenty argon2id checks, one for each refused attempt: over five seconds on the CI runner.
  }, 60_000);

  it("session_expires", async () => {
    await start();
    const HOUR = 60 * 60 * 1000;
    const read = (cookie: string) =>
      call(app, { method: "GET", url: "/v1/auth/session", headers: { cookie } });

    // Idle: two hours without a request ends it, even though eight hours have not passed.
    const idle = await signIn(app, EMAIL.exporter);
    api.advance(2 * HOUR - 1000);
    expect((await read(idle.cookie)).statusCode).toBe(200);
    api.advance(2 * HOUR - 1000); // seen a moment ago, so still alive
    expect((await read(idle.cookie)).statusCode).toBe(200);
    api.advance(2 * HOUR);
    expectProblem(await read(idle.cookie), 401, "unauthenticated");

    // Absolute: eight hours after sign-in it ends, however busy it was.
    const busy = await signIn(app, EMAIL.exporter);
    for (let hour = 1; hour <= 7; hour += 1) {
      api.advance(HOUR);
      expect((await read(busy.cookie)).statusCode, `hour ${hour}`).toBe(200);
    }
    api.advance(HOUR - 1000);
    expect((await read(busy.cookie)).statusCode).toBe(200);
    api.advance(1000);
    expectProblem(await read(busy.cookie), 401, "unauthenticated");
    // An ended session cannot act either.
    const act = await call(app, {
      method: "POST",
      url: "/v1/api-keys",
      headers: busy.headers,
      payload: { name: "late", scopes: ["title:issue"] },
    });
    expectProblem(act, 401, "unauthenticated");
  });

  it("sign_out_revokes_session", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.carrier);
    const response = await call(app, { method: "POST", url: "/v1/auth/sign-out", headers: signedIn.headers });
    expect(response.statusCode).toBe(204);
    // The cookie is cleared in the browser, with the same attributes it was set with.
    const cleared = sessionCookie(response);
    expect(cleared).toMatchObject({ value: "", httpOnly: true, secure: true, sameSite: "Strict", path: "/" });
    expect(cleared?.expires?.getTime()).toBeLessThan(Date.now());

    // And ended on the server: the old cookie, kept by someone, is no longer a session.
    expect((await sessionRow(signedIn.token))?.revoked_at).toBeInstanceOf(Date);
    expectProblem(
      await call(app, { method: "GET", url: "/v1/auth/session", headers: { cookie: signedIn.cookie } }),
      401,
      "unauthenticated",
    );
    // Signing out with no session is not an error.
    expect((await call(app, { method: "POST", url: "/v1/auth/sign-out" })).statusCode).toBe(204);
    expect(
      (await call(app, { method: "POST", url: "/v1/auth/sign-out", headers: { cookie: signedIn.cookie } }))
        .statusCode,
    ).toBe(204);
  });

  it("does not sign a user out for a request another site made (no CSRF token)", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.carrier);
    const forged = await call(app, {
      method: "POST",
      url: "/v1/auth/sign-out",
      headers: { cookie: signedIn.cookie, origin: "https://evil.example" },
    });
    expectProblem(forged, 403, "csrf-failed");
    expect(
      (await call(app, { method: "GET", url: "/v1/auth/session", headers: { cookie: signedIn.cookie } }))
        .statusCode,
    ).toBe(200);
  });

  it("makes a new session on every sign-in and ends the one that came with the request", async () => {
    await start();
    const first = await signIn(app, EMAIL.exporter);
    const again = await attempt(
      { email: EMAIL.exporter, password: PASSWORD },
      { origin: WEB, cookie: first.cookie },
    );
    expect(again.statusCode).toBe(204);
    const second = sessionCookie(again)?.value ?? "";
    expect(second).not.toBe(first.token);
    expectProblem(
      await call(app, { method: "GET", url: "/v1/auth/session", headers: { cookie: first.cookie } }),
      401,
      "unauthenticated",
    );
    expect(
      (
        await call(app, {
          method: "GET",
          url: "/v1/auth/session",
          headers: { cookie: `${SESSION_COOKIE}=${second}` },
        })
      ).statusCode,
    ).toBe(200);
  });

  it("never takes a session from a cookie it did not issue", async () => {
    await start();
    for (const value of ["", "made-up", "A".repeat(43), "../../etc/passwd", "a".repeat(5000)]) {
      const response = await call(app, {
        method: "GET",
        url: "/v1/auth/session",
        headers: { cookie: `${SESSION_COOKIE}=${value}` },
      });
      expectProblem(response, 401, "unauthenticated");
    }
    // A made-up cookie sent with a sign-in is not kept: the session gets a token of its own.
    const made = "B".repeat(43);
    const response = await attempt(
      { email: EMAIL.exporter, password: PASSWORD },
      { origin: WEB, cookie: `${SESSION_COOKIE}=${made}` },
    );
    expect(sessionCookie(response)?.value).not.toBe(made);
  });

  it("ends a disabled user's sessions at once", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.importer);
    await seeded.database.admin.query("update users set disabled_at = now() where email = $1", [
      EMAIL.importer,
    ]);
    try {
      expectProblem(
        await call(app, { method: "GET", url: "/v1/auth/session", headers: { cookie: signedIn.cookie } }),
        401,
        "unauthenticated",
      );
    } finally {
      await seeded.database.admin.query("update users set disabled_at = null where email = $1", [
        EMAIL.importer,
      ]);
    }
  });

  it("refuses a request that carries both an API key and a session cookie", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.carrier);
    const both = await call(app, {
      method: "GET",
      url: "/v1/auth/session",
      headers: { cookie: signedIn.cookie, ...bearer(seeded.keys["bank-a/bank-node"]) },
    });
    const problem = expectProblem(both, 400, "validation-error");
    expect(problem.detail).toBe("Send an API key or a session cookie, not both.");
  });

  it("asks a user of several organisations which one, and refuses one they are not in", async () => {
    await start();
    const ids = await seeded.database.admin.query<{ slug: string; id: string }>(
      "select slug, id from organisations",
    );
    const id = (slug: string) => ids.rows.find((row) => row.slug === slug)?.id ?? "";
    await seeded.database.admin.query(
      "insert into memberships (user_id, organisation_id, role) select id, $1, 'importer' from users where email = $2",
      [id("demo-imports-hamburg"), EMAIL.exporter],
    );
    try {
      const unsaid = expectProblem(
        await attempt({ email: EMAIL.exporter, password: PASSWORD }),
        400,
        "validation-error",
      );
      expect(unsaid.errors).toEqual([
        { path: "organisationId", message: "This user belongs to several organisations: say which one." },
      ]);
      const notMine = await attempt({
        email: EMAIL.exporter,
        password: PASSWORD,
        organisationId: id("bank-a"),
      });
      expect(expectProblem(notMine, 400, "validation-error").errors?.[0]?.path).toBe("organisationId");

      const chosen = await attempt({
        email: EMAIL.exporter,
        password: PASSWORD,
        organisationId: id("demo-imports-hamburg"),
      });
      expect(chosen.statusCode).toBe(204);
      const session = await call(app, {
        method: "GET",
        url: "/v1/auth/session",
        headers: { cookie: `${SESSION_COOKIE}=${sessionCookie(chosen)?.value}` },
      });
      expect(session.json()).toMatchObject({
        role: "importer",
        organisation: { name: "Demo Imports (Hamburg)" },
        orgAdmin: false,
      });
    } finally {
      await seeded.database.admin.query(
        "delete from memberships where organisation_id = $1 and user_id = (select id from users where email = $2)",
        [id("demo-imports-hamburg"), EMAIL.exporter],
      );
    }
  });

  it("makes an old password hash again with today's parameters when its owner signs in", async () => {
    await start();
    const argon2 = (await import("argon2")).default;
    const weak = await argon2.hash(PASSWORD, {
      type: argon2.argon2id,
      memoryCost: 8192,
      timeCost: 2,
      parallelism: 1,
    });
    await seeded.database.admin.query("update users set password_hash = $1 where email = $2", [
      weak,
      EMAIL.admin,
    ]);
    expect((await attempt({ email: EMAIL.admin, password: PASSWORD })).statusCode).toBe(204);
    const { rows } = await seeded.database.admin.query<{ password_hash: string }>(
      "select password_hash from users where email = $1",
      [EMAIL.admin],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(rows[0]?.password_hash ?? "", PASSWORD)).toBe(true);
  });

  it("keeps the password, the cookie and the CSRF token out of the logs and the audit trail", async () => {
    await start();
    const signedIn = await signIn(app, EMAIL.carrier);
    await attempt({ email: EMAIL.carrier, password: "another-wrong-password" });
    await call(app, { method: "POST", url: "/v1/auth/sign-out", headers: signedIn.headers });

    const audit = JSON.stringify(await auditRows(seeded));
    for (const text of [api.logs.text, audit]) {
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain("another-wrong-password");
      expect(text).not.toContain(signedIn.token);
      expect(text).not.toContain(signedIn.csrf);
    }
    // The logs name no person either: the route, the status and the request ID only.
    expect(api.logs.text).not.toContain(EMAIL.carrier);
    expect(api.logs.lines.length).toBeGreaterThan(3);
  });
});

describe.skipIf(!found.ok)("demo sign-in", () => {
  let seeded: Seeded;
  let app: App;
  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });
  afterEach(async () => {
    await app?.close();
  });

  it("demo_routes_absent_when_flag_off", async () => {
    app = (await authApp(seeded)).app; // DEMO_MODE is not set
    expectProblem(await call(app, { method: "GET", url: "/v1/auth/demo-users" }), 404, "not-found");
    const signIn = await call(app, {
      method: "POST",
      url: "/v1/auth/demo-sign-in",
      headers: { origin: WEB },
      payload: { userId: "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c" },
    });
    expectProblem(signIn, 404, "not-found");
    expect(signIn.headers["set-cookie"]).toBeUndefined();
    await app.close();

    app = (await authApp(seeded, { env: { DEMO_MODE: "false" } })).app;
    expectProblem(await call(app, { method: "GET", url: "/v1/auth/demo-users" }), 404, "not-found");
  });

  it("lists the seeded demo users and signs in as one, only in demo mode, and says so in the log and the audit", async () => {
    const api = await authApp(seeded, { env: { DEMO_MODE: "true" } });
    app = api.app;
    expect(
      api.logs.records().some((line) => line.level === 40 && String(line.msg).startsWith("DEMO_MODE is on")),
    ).toBe(true);

    const list = await call(app, { method: "GET", url: "/v1/auth/demo-users" });
    expect(list.statusCode).toBe(200);
    const users = list.json<{ id: string; name: string; organisation: string; role: string }[]>();
    expect(users.map((user) => [user.role, user.organisation])).toEqual([
      ["admin", "ClearShade Consortium (demo)"],
      ["carrier", "Demo Ocean Line"],
      ["exporter", "Demo Tea Exports (Colombo)"],
      ["importer", "Demo Imports (Hamburg)"],
    ]);
    // No email and no hash: the list is public.
    expect(list.body).not.toMatch(/@|argon2/);

    const exporter = users.find((user) => user.role === "exporter");
    const response = await call(app, {
      method: "POST",
      url: "/v1/auth/demo-sign-in",
      headers: { origin: WEB },
      payload: { userId: exporter?.id },
    });
    expect(response.statusCode).toBe(204);
    const cookie = sessionCookie(response);
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" });
    const session = await call(app, {
      method: "GET",
      url: "/v1/auth/session",
      headers: { cookie: `${SESSION_COOKIE}=${cookie?.value}` },
    });
    expect(session.json()).toMatchObject({ role: "exporter", demoMode: true });

    const entry = (await auditRows(seeded)).at(-1);
    expect(entry).toMatchObject({
      action: "auth.demo-sign-in",
      outcome: "success",
      actor_type: "user",
      actor_id: exporter?.id,
    });
  });

  it("signs in without a password only as a seeded demo user, and only from the web app", async () => {
    app = (await authApp(seeded, { env: { DEMO_MODE: "true" } })).app;
    // A real account that is not one of the demo users.
    const other = await seeded.database.admin.query<{ id: string }>(
      "insert into users (email, password_hash, display_name) values ('someone@demo.clearshade.test', '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g', 'Someone else') returning id",
    );
    // It belongs to an organisation like any other user, and is not listed.
    await seeded.database.admin.query(
      "insert into memberships (user_id, organisation_id, role) select $1, id, 'exporter' from organisations where slug = 'demo-tea-exports'",
      [other.rows[0]?.id],
    );
    const demo = (await call(app, { method: "GET", url: "/v1/auth/demo-users" })).json<{ id: string }[]>();
    expect(demo).toHaveLength(4);
    expect(demo.map((user) => user.id)).not.toContain(other.rows[0]?.id);
    const post = (userId: unknown, headers: Record<string, string> = { origin: WEB }) =>
      call(app, { method: "POST", url: "/v1/auth/demo-sign-in", headers, payload: { userId } });

    for (const userId of [other.rows[0]?.id, "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c", "not-a-uuid"]) {
      const refused = await post(userId);
      expectProblem(refused, 400, "validation-error");
      expect(refused.headers["set-cookie"]).toBeUndefined();
    }
    expectProblem(await post(demo[0]?.id, { origin: "https://evil.example" }), 403, "csrf-failed");
    expectProblem(await post(demo[0]?.id, {}), 403, "csrf-failed");

    // A disabled demo user is not a demo user.
    await seeded.database.admin.query("update users set disabled_at = now() where id = $1", [demo[0]?.id]);
    expectProblem(await post(demo[0]?.id), 400, "validation-error");
    await seeded.database.admin.query("update users set disabled_at = null where id = $1", [demo[0]?.id]);
  });
});
