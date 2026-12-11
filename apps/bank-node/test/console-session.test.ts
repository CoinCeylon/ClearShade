/*
 * Sign-in, the session and the CSRF token through the real node while it serves the console
 * (#30, #36, #39): the page with its policy, the cookie as a browser keeps it, and a state
 * change as the console sends it. console-host.test.ts covers the host of the pages on its own;
 * here the whole node is behind it, on a real database.
 *
 * The requests are the console's own (apps/bank-console/src/api/contract/), behind the small
 * browser of apps/bank-console/test/browser-fetch.ts, which keeps a cookie for the exact host
 * that set it.
 *
 * TEST VALUES ONLY: the officers and their one password are fixed values of console-world.ts.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  ApiError,
  declineRequest,
  explainError,
  fetchConfig,
  fetchInbox,
  fetchSession,
  setCsrfToken,
  signIn,
  signOut,
} from "../../bank-console/src/api/contract/index.js";
import { browser, type Browser } from "../../bank-console/test/browser-fetch.js";
import { CSP_NONCE_PLACEHOLDER } from "../src/console-host.js";
import { APPROVER, consoleWorld, OFFICER, PASSWORD, type ConsoleWorld } from "./console-world.js";
import { describeWithDatabase, useTestDatabase } from "./database.js";

// Each test builds a whole node on a real database: up to a second on a laptop, and the CI
// runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ORIGIN = "http://bank-a.localhost:4101";

async function refusal(call: Promise<unknown>): Promise<ApiError> {
  try {
    await call;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected the node to refuse, and it answered");
}

describeWithDatabase("sign-in, session and CSRF through the node that serves the console", () => {
  const database = useTestDatabase("console_session");
  let dist: string;
  const worlds: ConsoleWorld[] = [];

  beforeAll(() => {
    // A built console, reduced to what the host needs of one: a page with a place for the nonce,
    // and a file beside it.
    dist = mkdtempSync(join(tmpdir(), "console-session-"));
    writeFileSync(
      join(dist, "index.html"),
      `<!doctype html><meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}"><div id="root"></div>`,
    );
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "assets", "app.js"), "export {};\n");
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    setCsrfToken(undefined);
    await Promise.all(worlds.splice(0).map((world) => world.close()));
  });
  afterAll(() => rmSync(dist, { recursive: true, force: true }));

  /** A node that serves the console, and a browser tab on `origin`. */
  async function node(env: Record<string, string> = {}, origin = ORIGIN) {
    // Each test starts from an empty book; the officers and the audit log stay.
    await database().pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    const world = await consoleWorld(database().db, { env: { CONSOLE_DIST: dist, ...env } });
    worlds.push(world);
    const tab = browser((request) => world.node.app.inject(request), origin);
    return { world, tab };
  }
  const use = (tab: Browser) => vi.stubGlobal("fetch", tab.fetch);

  it("serves the page, signs an officer in, and takes a state change, as a browser sends them", async () => {
    const { world, tab } = await node();
    use(tab);

    // The page, under a policy that lets it talk to this node and to nothing else.
    const page = await tab.fetch("/inbox", { headers: { accept: "text/html" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const policy = page.headers.get("content-security-policy") ?? "";
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "frame-ancestors 'none'",
    ])
      expect(policy).toContain(directive);
    // No other origin anywhere in it: not the platform's, not an explorer's.
    expect(policy).not.toMatch(/https?:\/\//);
    expect(await page.text()).not.toContain(CSP_NONCE_PLACEHOLDER);

    // Who the console belongs to, before anyone signs in; and nobody is signed in.
    expect(await fetchConfig()).toMatchObject({ bankId: "bank-a", theme: "bank-a" });
    expect(await fetchSession()).toBeNull();
    expect(tab.cookies.size).toBe(0);

    // Sign-in: the answer is the officer and the CSRF token; the session itself is the cookie.
    const session = await signIn({ email: APPROVER.email, password: PASSWORD });
    expect(Object.keys(session).sort()).toEqual(["csrfToken", "officer"]);
    expect(Object.keys(session.officer).sort()).toEqual(["email", "id", "name", "role"]);
    const sent = tab.requests.at(-1);
    expect(sent).toMatchObject({ method: "POST", path: "/api/auth/sign-in", status: 200 });
    expect(JSON.parse(sent?.body ?? "{}")).toEqual({ email: APPROVER.email, password: PASSWORD });
    // No CSRF token on the sign-in itself: there is no session yet to protect.
    expect(sent?.headers["x-csrf-token"]).toBeUndefined();

    // One cookie, named for this bank, for this exact host, out of reach of scripts and of
    // other sites. Not `Secure` outside production: this machine's http would not send it back.
    expect(tab.setCookies).toHaveLength(1);
    const cookie = tab.setCookies[0];
    expect(cookie?.name).toBe("cs_bank_a_session");
    expect(cookie?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Object.keys(cookie?.attributes ?? {}).sort()).toEqual(["httponly", "max-age", "path", "samesite"]);
    expect(cookie?.attributes).toMatchObject({ path: "/", samesite: "Strict" });
    expect(Number(cookie?.attributes["max-age"])).toBeGreaterThan(0);
    // Neither the cookie nor the token is the other, and neither is in the page's reach by address.
    expect(session.csrfToken).not.toBe(cookie?.value);
    expect(sent?.path).not.toContain(cookie?.value ?? "-");

    // A reload: `GET /api/me` gives the same officer and the same token.
    setCsrfToken(undefined);
    expect(await fetchSession()).toEqual(session);

    // A state change, as the console sends it: the cookie, the CSRF token, an Idempotency-Key.
    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();
    const request = (await fetchInbox("awaiting_decision")).items[0];
    if (request === undefined) throw new Error("the inbox is empty");
    await declineRequest(request.id, "Outside the bank's limits", "11111111-2222-4333-8444-555555555555");
    const change = tab.requests.at(-1);
    expect(change).toMatchObject({ method: "POST", status: 204 });
    expect(change?.headers).toMatchObject({
      cookie: `cs_bank_a_session=${cookie?.value}`,
      "x-csrf-token": session.csrfToken,
      "idempotency-key": "11111111-2222-4333-8444-555555555555",
      "content-type": "application/json",
      origin: ORIGIN,
    });
    expect((await fetchInbox("declined")).items.map((item) => item.id)).toEqual([request.id]);
    // The audit row names the officer.
    const audit = await database().pool.query<{ actor: string }>(
      "select actor from audit_log where action = 'api.post /api/inbox/:id/decline' order by id desc limit 1",
    );
    expect(audit.rows[0]?.actor).toBe(session.officer.id);

    // Sign-out ends the session at the node, and the browser drops the cookie.
    await signOut();
    expect(tab.cookies.size).toBe(0);
    expect(tab.setCookies.at(-1)).toMatchObject({ name: "cs_bank_a_session", value: "" });
    expect(await fetchSession()).toBeNull();
    // The old cookie, kept by someone, opens nothing.
    const kept = await world.node.app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `cs_bank_a_session=${cookie?.value}` },
    });
    expect(kept.statusCode).toBe(401);
  });

  it("refuses a state change that does not carry the session's CSRF token, and one with no session", async () => {
    const { world, tab } = await node();
    use(tab);
    await signIn({ email: APPROVER.email, password: PASSWORD });
    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();
    const request = (await fetchInbox("all")).items[0];
    if (request === undefined) throw new Error("the inbox is empty");
    const decline = () => refusal(declineRequest(request.id, "No", crypto.randomUUID()));

    // The cookie alone is what another site could make the browser send. It is not enough.
    setCsrfToken(undefined);
    const noToken = await decline();
    expect(noToken.status).toBe(403);
    expect(noToken.problem.type).toMatch(/csrf-failed$/);
    expect(explainError(noToken).message).toBe("This page is out of date. Reload it and try again.");
    setCsrfToken("B".repeat(43));
    expect((await decline()).status).toBe(403);
    expect((await fetchInbox("declined")).items).toEqual([]);

    // Another browser, with no cookie: 401, whatever token it sends.
    const stranger = browser((sentRequest) => world.node.app.inject(sentRequest), ORIGIN);
    use(stranger);
    setCsrfToken("B".repeat(43));
    const noSession = await decline();
    expect(noSession.status).toBe(401);
    expect(explainError(noSession).message).toBe("Your session has ended. Sign in again to continue.");

    // An officer who is not an approver, with cookie and token in order: 403, and why.
    use(tab);
    await signIn({ email: OFFICER.email, password: PASSWORD });
    const notApprover = await decline();
    expect(notApprover.status).toBe(403);
    expect(explainError(notApprover).message).toBe("This action needs an approver.");
    // The sign-in replaced the approver's session: one cookie, and the old one is dead.
    expect(tab.cookies.size).toBe(1);
    const first = tab.setCookies[0]?.value ?? "";
    expect(tab.cookies.get("cs_bank_a_session")?.value).not.toBe(first);
    const old = await world.node.app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `cs_bank_a_session=${first}` },
    });
    expect(old.statusCode).toBe(401);
  });

  it("does not take another bank's cookie, even with a live session behind it", async () => {
    const { world, tab } = await node();
    use(tab);
    await signIn({ email: APPROVER.email, password: PASSWORD });
    const value = tab.cookies.get("cs_bank_a_session")?.value ?? "";
    // The same value under Bank C's name, as a browser on plain "localhost" would hold it for
    // another port: this node reads its own cookie only.
    const other = await world.node.app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: `cs_bank_c_session=${value}` },
    });
    expect(other.statusCode).toBe(401);
  });

  it("with CONSOLE_ORIGIN, serves the page and signs in on that host only", async () => {
    const { world, tab } = await node({ CONSOLE_ORIGIN: ORIGIN });

    // Asked for under another name of the machine, a page is sent to the console's own address.
    for (const host of ["localhost:4101", "127.0.0.1:4101", "bank-b.localhost:4101"]) {
      const moved = await world.node.app.inject({
        method: "GET",
        url: "/inbox?status=declined",
        headers: { host },
      });
      expect(moved.statusCode, host).toBe(308);
      expect(moved.headers.location).toBe(`${ORIGIN}/inbox?status=declined`);
      expect(moved.headers["set-cookie"]).toBeUndefined();
    }
    // Nobody signs in there: no cookie is ever set for "localhost".
    const elsewhere = await world.node.app.inject({
      method: "POST",
      url: "/api/auth/sign-in",
      headers: { host: "localhost:4101" },
      payload: { email: APPROVER.email, password: PASSWORD },
    });
    expect(elsewhere.statusCode).toBe(403);
    expect(elsewhere.headers["set-cookie"]).toBeUndefined();
    expect(elsewhere.json<{ detail: string }>().detail).toBe(
      `Open this bank's console at ${ORIGIN} to sign in.`,
    );

    // On its own host everything is as before.
    use(tab);
    const page = await tab.fetch("/", { headers: { accept: "text/html" } });
    expect(page.status).toBe(200);
    await signIn({ email: APPROVER.email, password: PASSWORD });
    expect([...tab.cookies.keys()]).toEqual(["cs_bank_a_session"]);
    expect(await fetchSession()).not.toBeNull();

    // What is not a browser looking for a page is answered under any name: the health checks
    // (a container asks 127.0.0.1) and the API (another bank's node asks by service name).
    for (const url of ["/healthz", "/readyz", "/api/config"]) {
      const answer = await world.node.app.inject({ method: "GET", url, headers: { host: "127.0.0.1:4101" } });
      expect(answer.statusCode, url).toBe(200);
    }
  });

  it("in production, names the cookie with the __Host- prefix and marks it Secure", async () => {
    const { tab } = await node({ NODE_ENV: "production" }, "https://console.bank-a.example");
    use(tab);
    await signIn({ email: APPROVER.email, password: PASSWORD });
    const cookie = tab.setCookies[0];
    // The prefix makes the browser refuse the cookie unless it is Secure, for "/" and host-only.
    expect(cookie?.name).toBe("__Host-cs_bank_a_session");
    expect(Object.keys(cookie?.attributes ?? {}).sort()).toEqual([
      "httponly",
      "max-age",
      "path",
      "samesite",
      "secure",
    ]);
    expect(cookie?.attributes).toMatchObject({ path: "/", samesite: "Strict" });
    expect(await fetchSession()).not.toBeNull();
  });
});
