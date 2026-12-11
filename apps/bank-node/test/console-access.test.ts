/*
 * Who may call the console API (#39): the role of every route, the CSRF token on everything
 * that changes something, the audit row of every such call, and the sign-in limit.
 */
import { randomUUID } from "node:crypto";

import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { peerSignature } from "../src/console/peers.js";
import { SIGN_IN_LIMITS } from "../src/routes/auth.js";
import {
  APPROVER,
  consoleWorld,
  LOAN_SYSTEM_KEY,
  PASSWORD,
  WEB_ORIGIN,
  type ConsoleWorld,
  type Signed,
} from "./console-world.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { expectProblem } from "./helpers.js";

// Each test here builds a whole node on its own database and sends it many requests: up to a
// second on a laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Every route under /api and who may call it, written out: a route that is added without a
 * line here, or whose access changes, fails `rbac_matrix_for_every_route`.
 */
const EXPECTED: Record<string, "public" | "officer" | "approver" | "peer" | "loan_system"> = {
  "GET /api/config": "public",
  "POST /api/auth/sign-in": "public",
  "POST /api/auth/sign-out": "public",
  "GET /api/me": "public",
  "GET /api/docs": "officer",
  "GET /api/inbox": "officer",
  "GET /api/inbox/:id/due-diligence": "officer",
  "POST /api/inbox/:id/approve": "approver",
  "POST /api/inbox/:id/decline": "approver",
  "GET /api/sagas/:id": "officer",
  "GET /api/sagas/:id/stream": "officer",
  "GET /api/portfolio": "officer",
  "GET /api/loans/:id": "officer",
  "POST /api/loans/:id/enforce": "approver",
  "POST /api/loans/:id/release-pledge": "approver",
  "GET /api/claims": "officer",
  "POST /api/claims/:id/renew": "approver",
  "POST /api/claims/:id/release": "approver",
  "POST /api/shipments/check": "officer",
  "GET /api/listings/pending": "officer",
  "POST /api/listings/:id/approve": "approver",
  "POST /api/listings/:id/cancel": "approver",
  "GET /api/alerts": "officer",
  "POST /api/alerts/:id/ack": "officer",
  "POST /api/reconcile": "approver",
  "POST /api/peer/mode-a-terms": "peer",
  "GET /api/mode-a": "officer",
  "POST /api/mode-a/:id/confirm-payment": "approver",
  "POST /api/mode-a/:id/sign-release": "approver",
  "POST /api/demo/tusd-mint": "public",
  "POST /api/booking/shipments/check": "loan_system",
  "POST /api/booking/loans": "loan_system",
  "GET /api/booking/loans/:reference": "loan_system",
  "POST /api/booking/loans/:reference/close": "loan_system",
};

describeWithDatabase("who may call the console API", () => {
  const testDatabase = useTestDatabase("access");
  let database: TestDatabase;
  let world: ConsoleWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    // Bank C in demo mode with a loan system: the one node that has every route there is.
    world = await consoleWorld(database.db, { bank: "bank-c", demoMode: true });
  });
  afterEach(async () => {
    await world.close();
  });

  type Route = { method: "GET" | "POST"; url: string; access: string; path: string };
  const routes = (): Route[] =>
    world.node.app.apiRoutes.map((route) => ({
      method: route.method as "GET" | "POST",
      url: route.url,
      access: route.access,
      // A well-formed ID that names nothing.
      path: route.url.replace(":id", randomUUID()).replace(":reference", "no-such-booking"),
    }));
  const auditRows = async (requestId: unknown) =>
    (
      await database.pool.query<{
        actor: string;
        action: string;
        detail: { status: number; outcome: string };
      }>("select actor, action, detail from audit_log where request_id = $1", [requestId])
    ).rows;

  it("rbac_matrix_for_every_route", async () => {
    const found = Object.fromEntries(routes().map((route) => [`${route.method} ${route.url}`, route.access]));
    expect(found).toEqual(EXPECTED);

    for (const route of routes()) {
      const name = `${route.method} ${route.url}`;
      const body = route.method === "POST" ? {} : undefined;
      if (route.access === "officer" || route.access === "approver") {
        // Nobody: 401. A cookie that is not a session: 401.
        expectProblem(await world.call(null, route.method, route.path, body), 401, "unauthenticated");
        expectProblem(
          await world.call(
            { cookie: "cs_bank_c_session=not-a-session", csrf: "x" },
            route.method,
            route.path,
            body,
          ),
          401,
          "unauthenticated",
        );
        // The loan system's key is not a session either.
        expectProblem(
          await world.call(null, route.method, route.path, body, {
            authorization: `Bearer ${LOAN_SYSTEM_KEY}`,
          }),
          401,
          "unauthenticated",
        );
      }
      if (route.access === "approver") {
        // An officer who is not an approver: 403, whatever else the request holds.
        const refused = await world.call(world.officer, route.method, route.path, body);
        expectProblem(refused, 403, "forbidden");
        expect(JSON.parse(refused.body), name).toMatchObject({ detail: "This action needs an approver." });
        // An approver gets past the guard: whatever the answer is, it is not about who they are.
        const allowed = await world.call(world.approver, route.method, route.path, body);
        expect([401, 403], name).not.toContain(allowed.statusCode);
      }
      if (route.access === "officer") {
        for (const who of [world.officer, world.approver]) {
          const allowed = await world.call(who, route.method, route.path, body);
          expect([401, 403], name).not.toContain(allowed.statusCode);
        }
      }
      if (route.access === "loan_system") {
        // No key, a wrong key, and an approver's session with no key: all 401. Ten wrong keys a
        // minute are answered at all, and this test sends more than that over the four routes.
        world.clock.advance(60_000);
        const wrong: Record<string, string>[] = [
          {},
          { authorization: "Bearer not-the-loan-systems-key-0123456789" },
        ];
        for (const headers of wrong)
          expectProblem(
            await world.call(null, route.method, route.path, body, headers),
            401,
            "unauthenticated",
          );
        expectProblem(
          await world.call(world.approver, route.method, route.path, body),
          401,
          "unauthenticated",
        );
        const allowed = await world.call(null, route.method, route.path, body, {
          authorization: `Bearer ${LOAN_SYSTEM_KEY}`,
        });
        expect([401, 403], name).not.toContain(allowed.statusCode);
      }
      if (route.access === "peer") {
        // An approver's session is not another bank's node.
        const terms = {
          listingId: "lst-1",
          titleId: "ef".repeat(32),
          buyer: "b0".repeat(28),
          expiresAt: world.clock.now() + 86_400_000,
          terms: { price: 100, lender_amount: 50, currency: "USD", remittance_account: "ACC-1" },
          termsSalt: "5a".repeat(32),
          termsHash: "7e".repeat(32),
        };
        expectProblem(await world.call(world.approver, "POST", route.path, terms), 401, "unauthenticated");
        expectProblem(await world.call(null, "POST", route.path, terms), 401, "unauthenticated");
      }
    }
  });

  it("csrf_required_on_state_changes", async () => {
    const changing = routes().filter(
      (route) => route.method !== "GET" && (route.access === "officer" || route.access === "approver"),
    );
    expect(changing.length).toBeGreaterThan(10);
    const other: Signed = world.officer;
    for (const route of changing) {
      const name = `${route.method} ${route.url}`;
      const inject = (csrf: string | undefined) =>
        world.node.app.inject({
          method: route.method,
          url: route.path,
          headers: { cookie: world.approver.cookie, ...(csrf === undefined ? {} : { "x-csrf-token": csrf }) },
          payload: {},
        });
      // No token; a made-up token; the token of another officer's session.
      for (const csrf of [undefined, "A".repeat(43), other.csrf]) {
        const refused = await inject(csrf);
        expectProblem(refused, 403, "csrf-failed");
        // The refusal is itself on record.
        const rows = await auditRows(refused.headers["x-request-id"]);
        expect(rows, name).toHaveLength(1);
        expect(rows[0]?.detail).toMatchObject({ status: 403, outcome: "refused" });
      }
      const allowed = await inject(world.approver.csrf);
      expect(allowed.statusCode, name).not.toBe(403);
    }
    // A GET needs no token: it changes nothing.
    expect(
      (await world.node.app.inject({ url: "/api/inbox", headers: { cookie: world.approver.cookie } }))
        .statusCode,
    ).toBe(200);
  });

  it("writes an audit row for every call that changes something, with who, what and the outcome", async () => {
    for (const route of routes().filter((candidate) => candidate.method !== "GET")) {
      // Sign-in and sign-out write their own rows (officer.sign_in, officer.sign_out): auth.test.ts.
      if (route.url.startsWith("/api/auth/")) continue;
      const name = `${route.method} ${route.url}`;
      const who = route.access === "officer" || route.access === "approver" ? world.approver : null;
      const response = await world.call(
        who,
        route.method,
        route.path,
        {},
        {
          ...(route.access === "loan_system" ? { authorization: `Bearer ${LOAN_SYSTEM_KEY}` } : {}),
          ...(route.url === "/api/demo/tusd-mint" ? { origin: WEB_ORIGIN } : {}),
        },
      );
      const rows = await auditRows(response.headers["x-request-id"]);
      expect(rows, name).toHaveLength(1);
      expect(rows[0]?.action, name).toBe(`api.post ${route.url}`);
      expect(rows[0]?.detail.status, name).toBe(response.statusCode);
      expect(rows[0]?.detail.outcome, name).toBe(response.statusCode < 300 ? "done" : "refused");
      if (who !== null) expect(rows[0]?.actor, name).toMatch(/^[0-9a-f-]{36}$/);
      else expect(["anonymous", "loan-system"], name).toContain(rows[0]?.actor);
    }
    // Reading writes nothing.
    const read = await world.call(world.officer, "GET", "/api/portfolio");
    expect(await auditRows(read.headers["x-request-id"])).toHaveLength(0);
  });

  it("sign_in_rate_limited", async () => {
    const attempt = (password: string) =>
      world.node.app.inject({
        method: "POST",
        url: "/api/auth/sign-in",
        payload: { email: APPROVER.email, password },
      });
    for (let failed = 0; failed < SIGN_IN_LIMITS.perEmail.limit; failed += 1)
      expectProblem(await attempt("not-the-password"), 401, "unauthenticated");
    // From here the right password is refused too, until the window has passed.
    for (const password of ["not-the-password", PASSWORD]) {
      const limited = await attempt(password);
      expectProblem(limited, 429, "rate-limited");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    }
  });

  it("gives a new session at every sign-in, and ends the one the browser held", async () => {
    const before = world.approver;
    const again = await world.node.app.inject({
      method: "POST",
      url: "/api/auth/sign-in",
      headers: { cookie: before.cookie },
      payload: { email: APPROVER.email, password: PASSWORD },
    });
    expect(again.statusCode).toBe(200);
    const cookie = String(again.headers["set-cookie"]).split(";")[0] ?? "";
    expect(cookie).not.toBe(before.cookie);
    expect(again.json<{ csrfToken: string }>().csrfToken).not.toBe(before.csrf);
    // The old cookie is worth nothing now.
    expectProblem(await world.call(before, "GET", "/api/inbox"), 401, "unauthenticated");
    expect((await world.node.app.inject({ url: "/api/inbox", headers: { cookie } })).statusCode).toBe(200);
  });

  it("answers no other origin: no route but the faucet sends a CORS header", async () => {
    for (const route of routes().filter((candidate) => candidate.url !== "/api/demo/tusd-mint")) {
      const response = await world.call(
        world.approver,
        route.method,
        route.path,
        route.method === "POST" ? {} : undefined,
        {
          origin: "https://elsewhere.example",
        },
      );
      expect(response.headers["access-control-allow-origin"], route.url).toBeUndefined();
    }
  });

  it("has no loan-booking API without the loan system's key, and takes a peer's message only with its HMAC", async () => {
    await world.close();
    const peer = {
      id: "bank-a",
      name: "Bank A",
      url: "http://bank-a.test",
      secret: Uint8Array.from(Buffer.alloc(32, 0x5c)),
    };
    world = await consoleWorld(database.db, { bank: "bank-c", loanSystemKey: undefined, peers: [peer] });
    expect(world.node.app.apiRoutes.filter((route) => route.url.startsWith("/api/booking"))).toEqual([]);
    expectProblem(
      await world.call(
        null,
        "POST",
        "/api/booking/loans",
        {},
        { authorization: `Bearer ${LOAN_SYSTEM_KEY}` },
      ),
      404,
      "not-found",
    );
    // A session does not stand in for the HMAC; the HMAC needs no session.
    const body = {
      listingId: "lst-9",
      titleId: "ef".repeat(32),
      buyer: "b0".repeat(28),
      expiresAt: world.clock.now() + 86_400_000,
      terms: { price: 100, lender_amount: 50, currency: "USD", remittance_account: "ACC-1" },
      termsSalt: "5a".repeat(32),
      termsHash: "7e".repeat(32),
    };
    const signed = await world.call(null, "POST", "/api/peer/mode-a-terms", body, {
      "x-peer-id": "bank-a",
      "x-peer-timestamp": String(world.clock.now()),
      "x-peer-signature": peerSignature(peer.secret, "bank-a", world.clock.now(), body),
    });
    // Past the guard: refused for what it says (its hash is made up), not for who sent it.
    expectProblem(signed, 400, "validation-error");
  });
});
