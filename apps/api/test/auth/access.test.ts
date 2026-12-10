import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { App } from "../../src/app.js";
import { hashApiKey } from "../../src/auth/api-keys.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  authApp,
  auditRows,
  bearer,
  call,
  EMAIL,
  freshAddress,
  seededDatabase,
  signIn,
  WEB,
  type AuthApp,
  type Seeded,
} from "./harness.js";

const found = await findTestDatabase();

describe.skipIf(!found.ok)("access control", () => {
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

  /** The API, with two test routes standing in for endpoints of later issues. */
  async function start(env: Record<string, string> = {}) {
    api = await authApp(seeded, { env });
    app = api.app;
    app.post("/v1/test/lookup", { config: { permission: "bl:lookup" } }, () => ({ found: true }));
    app.post("/v1/test/issue", { config: { permission: "title:issue" } }, () => ({ issued: true }));
    app.get("/v1/test/verify", { config: { permission: "title:verify" } }, () => ({ verified: true }));
  }
  const bankKey = () => seeded.keys["bank-a/bank-node"];
  const carrierKey = () => seeded.keys["demo-ocean-line/carrier-simulator"];
  const newKey = (
    headers: Record<string, string>,
    payload: object = { name: `key-${freshAddress()}`, scopes: ["title:issue"] },
  ) => call(app, { method: "POST", url: "/v1/api-keys", headers, payload });

  describe("CSRF", () => {
    it("csrf_required_for_cookie_post", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const admin = await signIn(app, EMAIL.admin);
      const before = (await seeded.database.admin.query("select 1 from api_keys")).rowCount;

      const without = await newKey({ cookie: carrier.cookie, origin: WEB });
      expectProblem(without, 403, "csrf-failed");
      for (const token of ["", "wrong", carrier.csrf.slice(0, -1), `${carrier.csrf}A`, admin.csrf]) {
        const response = await newKey({ cookie: carrier.cookie, origin: WEB, "x-csrf-token": token });
        expectProblem(response, 403, "csrf-failed");
      }
      // Nothing was made by any of them.
      expect((await seeded.database.admin.query("select 1 from api_keys")).rowCount).toBe(before);

      const withToken = await newKey(carrier.headers);
      expect(withToken.statusCode).toBe(201);
    });

    it("cross_origin_post_refused", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      // The right token, but the request was not made by the web app's pages.
      for (const origin of ["https://evil.example", "http://localhost:3001", `${WEB}.evil.example`, "null"]) {
        const response = await newKey({ ...carrier.headers, origin });
        expectProblem(response, 403, "csrf-failed");
      }
      const { origin: _origin, ...noOrigin } = carrier.headers;
      void _origin;
      expectProblem(await newKey(noOrigin), 403, "csrf-failed");
    });

    it("does not ask a request that only reads for a token", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const list = await call(app, {
        method: "GET",
        url: "/v1/api-keys",
        headers: { cookie: carrier.cookie },
      });
      expect(list.statusCode).toBe(200);
    });

    it("csrf_not_required_for_api_key", async () => {
      await start();
      // No Origin, no token: an API key is sent by the caller's own code, never by a browser on its own.
      const response = await call(app, {
        method: "POST",
        url: "/v1/test/lookup",
        headers: bearer(bankKey()),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ found: true });
    });
  });

  describe("roles and scopes on a request", () => {
    it("answers 401 without credentials and 403 with the wrong role, and records the 403", async () => {
      await start();
      expectProblem(
        await call(app, { method: "POST", url: "/v1/test/issue", headers: { origin: WEB } }),
        401,
        "unauthenticated",
      );

      const exporter = await signIn(app, EMAIL.exporter);
      const before = (await auditRows(seeded)).length;
      const denied = await call(app, { method: "POST", url: "/v1/test/issue", headers: exporter.headers });
      const problem = expectProblem(denied, 403, "forbidden");
      // The answer does not say what would have been needed.
      expect(JSON.stringify(problem)).not.toMatch(/carrier|title:issue/);
      const rows = await auditRows(seeded);
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toMatchObject({
        action: "access.denied",
        outcome: "denied",
        actor_type: "user",
        actor_id: exporter.session.user.id,
        request_id: denied.headers["x-request-id"],
        details: { permission: "title:issue", reason: "role", route: "/v1/test/issue" },
      });

      const carrier = await signIn(app, EMAIL.carrier);
      expect(
        (await call(app, { method: "POST", url: "/v1/test/issue", headers: carrier.headers })).statusCode,
      ).toBe(200);
    });

    it("api_key_scope_enforced", async () => {
      await start();
      // The bank's key has bl:lookup. Take it away and the same key is refused.
      expect(
        (await call(app, { method: "POST", url: "/v1/test/lookup", headers: bearer(bankKey()) })).statusCode,
      ).toBe(200);
      await seeded.database.admin.query(
        "update api_keys set scopes = array_remove(scopes, 'bl:lookup') where key_hash = $1",
        [hashApiKey(bankKey() ?? "")],
      );
      try {
        const denied = await call(app, {
          method: "POST",
          url: "/v1/test/lookup",
          headers: bearer(bankKey()),
        });
        expectProblem(denied, 403, "forbidden");
        expect((await auditRows(seeded)).at(-1)).toMatchObject({
          action: "access.denied",
          actor_type: "api_key",
          details: { permission: "bl:lookup", reason: "scope" },
        });
      } finally {
        await seeded.database.admin.query(
          "update api_keys set scopes = array_append(scopes, 'bl:lookup') where key_hash = $1",
          [hashApiKey(bankKey() ?? "")],
        );
      }
      // A carrier's key has no bank permission, whatever its scopes say.
      await seeded.database.admin.query(
        "update api_keys set scopes = array_append(scopes, 'bl:lookup') where key_hash = $1",
        [hashApiKey(carrierKey() ?? "")],
      );
      try {
        expectProblem(
          await call(app, { method: "POST", url: "/v1/test/lookup", headers: bearer(carrierKey()) }),
          403,
          "forbidden",
        );
        expect(
          (await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(carrierKey()) }))
            .statusCode,
        ).toBe(200);
      } finally {
        await seeded.database.admin.query(
          "update api_keys set scopes = array_remove(scopes, 'bl:lookup') where key_hash = $1",
          [hashApiKey(carrierKey() ?? "")],
        );
      }
    });

    it("lets anyone verify a title: no sign-in, no scope", async () => {
      await start();
      for (const headers of [{}, bearer(bankKey())])
        expect((await call(app, { method: "GET", url: "/v1/test/verify", headers })).statusCode).toBe(200);
    });
  });

  describe("API keys as credentials", () => {
    it("gives one 401 for a key that is unknown, malformed, of another scheme or live", async () => {
      await start();
      const live = (bankKey() ?? "").replace("cs_test_", "cs_live_");
      const answers = new Set<string>();
      for (const authorization of [
        `Bearer cs_test_${"A".repeat(43)}`,
        "Bearer cs_test_short",
        `Bearer ${live}`,
        "Bearer",
        "Bearer  ",
        `Basic ${Buffer.from("user:placeholder").toString("base64")}`,
        `bearer ${bankKey()}`,
        `Bearer ${bankKey()} extra`,
        bankKey() ?? "",
      ]) {
        const response = await call(app, {
          method: "POST",
          url: "/v1/test/lookup",
          headers: { authorization },
        });
        const problem = expectProblem(response, 401, "unauthenticated");
        expect(response.headers["www-authenticate"]).toBe("Bearer");
        answers.add(JSON.stringify({ ...problem, requestId: "" }));
      }
      expect(answers.size).toBe(1);
    });

    it("revoked_api_key_rejected", async () => {
      await start();
      const hash = hashApiKey(carrierKey() ?? "");
      const use = () => call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(carrierKey()) });
      expect((await use()).statusCode).toBe(200);

      await seeded.database.admin.query("update api_keys set revoked_at = now() where key_hash = $1", [hash]);
      const revoked = await use();
      const unknown = await call(app, {
        method: "POST",
        url: "/v1/test/issue",
        headers: bearer(`cs_test_${"A".repeat(43)}`),
      });
      expectProblem(revoked, 401, "unauthenticated");
      // The same answer as for a key that never existed.
      expect({ ...revoked.json<object>(), requestId: "" }).toEqual({
        ...unknown.json<object>(),
        requestId: "",
      });
      await seeded.database.admin.query("update api_keys set revoked_at = null where key_hash = $1", [hash]);

      // An expired key is refused the same way, from the moment it expires.
      await seeded.database.admin.query("update api_keys set expires_at = $2 where key_hash = $1", [
        hash,
        new Date(api.now().getTime() + 60_000),
      ]);
      expect((await use()).statusCode).toBe(200);
      api.advance(60_000);
      expectProblem(await use(), 401, "unauthenticated");
      await seeded.database.admin.query("update api_keys set expires_at = null where key_hash = $1", [hash]);
      expect((await use()).statusCode).toBe(200);
    });

    it("stops an address after 20 refused keys in a minute, valid key or not", async () => {
      await start();
      const address = freshAddress();
      const wrong = bearer(`cs_test_${"B".repeat(43)}`);
      const post = (headers: Record<string, string>, remoteAddress = address) =>
        app.inject({ method: "POST", url: "/v1/test/lookup", headers, remoteAddress });
      for (let count = 1; count <= 20; count += 1)
        expect((await post(wrong)).statusCode, `attempt ${count}`).toBe(401);

      const next = await post(wrong);
      expectProblem(next, 429, "rate-limited");
      expect(Number(next.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      expectProblem(await post(bearer(bankKey())), 429, "rate-limited");
      // Another address is not held back, and a request with no key from the same address is not either.
      expect((await post(bearer(bankKey()), freshAddress())).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/v1/ping", remoteAddress: address })).statusCode).toBe(
        200,
      );
    });

    it("notes when a key was last used, at most once a minute", async () => {
      await start();
      const hash = hashApiKey(bankKey() ?? "");
      const lastUsed = async () =>
        (
          await seeded.database.admin.query<{ last_used_at: Date | null }>(
            "select last_used_at from api_keys where key_hash = $1",
            [hash],
          )
        ).rows[0]?.last_used_at ?? null;
      const use = () => call(app, { method: "POST", url: "/v1/test/lookup", headers: bearer(bankKey()) });
      await seeded.database.admin.query("update api_keys set last_used_at = null where key_hash = $1", [
        hash,
      ]);

      await use();
      const first = await lastUsed();
      expect(first?.getTime()).toBe(api.now().getTime());
      api.advance(59_000);
      await use();
      expect((await lastUsed())?.getTime()).toBe(first?.getTime());
      api.advance(2_000);
      await use();
      expect((await lastUsed())?.getTime()).toBe(api.now().getTime());
    });
  });

  describe("managing API keys", () => {
    it("api_key_shown_once", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const created = await newKey(carrier.headers, { name: "booking-system", scopes: ["title:issue"] });
      expect(created.statusCode).toBe(201);
      expect(created.headers["cache-control"]).toBe("no-store");
      const body = created.json<{
        id: string;
        key: string;
        prefix: string;
        name: string;
        role: string;
        scopes: string[];
        revokedAt: null;
      }>();
      expect(body.key).toMatch(/^cs_test_[A-Za-z0-9_-]{43}$/);
      expect(body).toMatchObject({
        name: "booking-system",
        role: "carrier",
        scopes: ["title:issue"],
        prefix: body.key.slice(0, 12),
        revokedAt: null,
      });

      // It works at once.
      expect(
        (await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(body.key) })).statusCode,
      ).toBe(200);

      // And is never shown again: not in the list, not by asking for it.
      const list = await call(app, {
        method: "GET",
        url: "/v1/api-keys",
        headers: { cookie: carrier.cookie },
      });
      expect(list.statusCode).toBe(200);
      expect(list.body).not.toContain(body.key);
      expect(list.body).not.toContain(hashApiKey(body.key));
      const listed = list.json<Record<string, unknown>[]>().find((entry) => entry.id === body.id);
      expect(listed).toMatchObject({
        name: "booking-system",
        prefix: body.prefix,
        scopes: ["title:issue"],
        lastUsedAt: api.now().toISOString(),
      });
      expect(listed).not.toHaveProperty("key");
      expect(listed).not.toHaveProperty("keyHash");
      expectProblem(
        await call(app, {
          method: "GET",
          url: `/v1/api-keys/${body.id}`,
          headers: { cookie: carrier.cookie },
        }),
        404,
        "not-found",
      );
    });

    it("api_key_stored_as_sha256_only", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const key = (
        await newKey(carrier.headers, { name: "warehouse-system", scopes: ["title:issue"] })
      ).json<{ key: string; id: string }>();
      const { rows } = await seeded.database.admin.query<{ key_hash: string; prefix: string }>(
        "select key_hash, prefix from api_keys where id = $1",
        [key.id],
      );
      expect(rows[0]).toEqual({ key_hash: hashApiKey(key.key), prefix: key.key.slice(0, 12) });

      const everything = await dumpEverything(seeded.database.admin);
      expect(everything).not.toContain(key.key);
      // Nothing longer than the 12-character prefix of any key is stored, the audit trail included.
      expect(everything).not.toMatch(/cs_test_[A-Za-z0-9_-]{5,}/);
      expect(api.logs.text).not.toContain(key.key);
      expect(api.logs.text).not.toMatch(/cs_test_[A-Za-z0-9_-]{5,}/);
    });

    it("live_api_keys_refused", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const before = (await seeded.database.admin.query("select 1 from api_keys")).rowCount;
      for (const extra of [
        { environment: "live" },
        { environment: "production" },
        { prefix: "cs_live_" },
        { live: true },
      ]) {
        const response = await newKey(carrier.headers, {
          name: "a live key",
          scopes: ["title:issue"],
          ...extra,
        });
        expectProblem(response, 400, "validation-error");
        expect(response.body).not.toMatch(/"key"/);
      }
      expect((await seeded.database.admin.query("select 1 from api_keys")).rowCount).toBe(before);
      // Asking for a test key is the only thing that can be asked.
      const test = await newKey(carrier.headers, {
        name: "a test key",
        scopes: ["title:issue"],
        environment: "test",
      });
      expect(test.json<{ key: string }>().key.startsWith("cs_test_")).toBe(true);
      expect(
        (await seeded.database.admin.query("select 1 from api_keys where prefix not like 'cs_test_%'"))
          .rowCount,
      ).toBe(0);
    });

    it("revokes a key through the API: it stops working and stays in the list as revoked", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const key = (await newKey(carrier.headers, { name: "to-be-revoked", scopes: ["title:issue"] })).json<{
        key: string;
        id: string;
      }>();
      const revoke = () =>
        call(app, { method: "POST", url: `/v1/api-keys/${key.id}/revoke`, headers: carrier.headers });

      expectProblem(
        await call(app, {
          method: "POST",
          url: `/v1/api-keys/${key.id}/revoke`,
          headers: { cookie: carrier.cookie, origin: WEB },
        }),
        403,
        "csrf-failed",
      );
      expect(
        (await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(key.key) })).statusCode,
      ).toBe(200);

      expect((await revoke()).statusCode).toBe(204);
      expectProblem(
        await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(key.key) }),
        401,
        "unauthenticated",
      );
      const list = (
        await call(app, { method: "GET", url: "/v1/api-keys", headers: { cookie: carrier.cookie } })
      ).json<{ id: string; revokedAt: string | null }[]>();
      expect(list.find((entry) => entry.id === key.id)?.revokedAt).toBe(api.now().toISOString());

      // Revoking again changes nothing, and the first time is the one recorded.
      api.advance(5_000);
      expect((await revoke()).statusCode).toBe(204);
      const again = (
        await call(app, { method: "GET", url: "/v1/api-keys", headers: { cookie: carrier.cookie } })
      ).json<{ id: string; revokedAt: string | null }[]>();
      expect(again.find((entry) => entry.id === key.id)?.revokedAt).toBe(
        new Date(api.now().getTime() - 5_000).toISOString(),
      );

      expectProblem(
        await call(app, {
          method: "POST",
          url: "/v1/api-keys/3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c/revoke",
          headers: carrier.headers,
        }),
        404,
        "not-found",
      );
      expectProblem(
        await call(app, { method: "POST", url: "/v1/api-keys/not-a-uuid/revoke", headers: carrier.headers }),
        400,
        "validation-error",
      );
    });

    it("keeps one organisation's keys from another's admin, and gives the platform admin all of them", async () => {
      await start();
      const carrier = await signIn(app, EMAIL.carrier);
      const admin = await signIn(app, EMAIL.admin);
      const bank =
        (
          await seeded.database.admin.query<{ id: string }>(
            "select id from organisations where slug = 'bank-a'",
          )
        ).rows[0]?.id ?? "";
      const bankKeyId =
        (
          await seeded.database.admin.query<{ id: string }>(
            "select id from api_keys where organisation_id = $1",
            [bank],
          )
        ).rows[0]?.id ?? "";

      // The carrier's admin sees only the carrier's keys, and cannot name the bank.
      const own = (
        await call(app, { method: "GET", url: "/v1/api-keys", headers: { cookie: carrier.cookie } })
      ).json<{ id: string }[]>();
      expect(own.map((entry) => entry.id)).not.toContain(bankKeyId);
      const before = (await auditRows(seeded)).length;
      expectProblem(
        await call(app, {
          method: "GET",
          url: `/v1/api-keys?organisationId=${bank}`,
          headers: { cookie: carrier.cookie },
        }),
        403,
        "forbidden",
      );
      expectProblem(
        await newKey(carrier.headers, { name: "for the bank", scopes: ["bl:lookup"], organisationId: bank }),
        403,
        "forbidden",
      );
      expect(
        (await auditRows(seeded)).slice(before).map((row) => [row.action, row.outcome, row.target_id]),
      ).toEqual([
        ["access.denied", "denied", bank],
        ["access.denied", "denied", bank],
      ]);
      // The bank's key looks, to the carrier, like a key that does not exist.
      const hidden = await call(app, {
        method: "POST",
        url: `/v1/api-keys/${bankKeyId}/revoke`,
        headers: carrier.headers,
      });
      const missing = await call(app, {
        method: "POST",
        url: "/v1/api-keys/3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c/revoke",
        headers: carrier.headers,
      });
      expectProblem(hidden, 404, "not-found");
      expect({ ...hidden.json<object>(), requestId: "", instance: "" }).toEqual({
        ...missing.json<object>(),
        requestId: "",
        instance: "",
      });
      expect(
        (await call(app, { method: "POST", url: "/v1/test/lookup", headers: bearer(bankKey()) })).statusCode,
      ).toBe(200);

      // The platform admin may: list the bank's keys, make one for it, revoke it.
      const listed = await call(app, {
        method: "GET",
        url: `/v1/api-keys?organisationId=${bank}`,
        headers: { cookie: admin.cookie },
      });
      expect(listed.json<{ id: string }[]>().map((entry) => entry.id)).toContain(bankKeyId);
      const made = await newKey(admin.headers, {
        name: "second-node",
        scopes: ["bl:lookup"],
        organisationId: bank,
      });
      expect(made.statusCode).toBe(201);
      expect(made.json()).toMatchObject({ role: "bank_node", scopes: ["bl:lookup"] });
      const revoked = await call(app, {
        method: "POST",
        url: `/v1/api-keys/${made.json<{ id: string }>().id}/revoke`,
        headers: admin.headers,
      });
      expect(revoked.statusCode).toBe(204);
    });

    it("refuses a member who does not administer the organisation", async () => {
      await start();
      await seeded.database.admin.query(
        "update memberships set is_org_admin = false where user_id = (select id from users where email = $1)",
        [EMAIL.carrier],
      );
      try {
        const member = await signIn(app, EMAIL.carrier);
        expect(member.session.orgAdmin).toBe(false);
        expectProblem(
          await call(app, { method: "GET", url: "/v1/api-keys", headers: { cookie: member.cookie } }),
          403,
          "forbidden",
        );
        expectProblem(await newKey(member.headers), 403, "forbidden");
        expect((await auditRows(seeded)).at(-1)).toMatchObject({
          action: "access.denied",
          details: { permission: "api-key:manage-own", reason: "org-admin" },
        });
      } finally {
        await seeded.database.admin.query(
          "update memberships set is_org_admin = true where user_id = (select id from users where email = $1)",
          [EMAIL.carrier],
        );
      }
    });

    it("refuses a key for an organisation that has none, a scope the key's role lacks, a past expiry and a used name", async () => {
      await start();
      const exporter = await signIn(app, EMAIL.exporter);
      expectProblem(
        await newKey(exporter.headers, { name: "exporter key", scopes: ["document:upload"] }),
        403,
        "forbidden",
      );

      const carrier = await signIn(app, EMAIL.carrier);
      const badScope = await newKey(carrier.headers, {
        name: "too much",
        scopes: ["title:issue", "bl:lookup", "member:manage", "*"],
      });
      expect(expectProblem(badScope, 400, "validation-error").errors?.map((entry) => entry.path)).toEqual([
        "scopes.1",
        "scopes.2",
        "scopes.3",
      ]);
      for (const payload of [
        { name: "", scopes: ["title:issue"] },
        { name: "x".repeat(81), scopes: ["title:issue"] },
        { name: "no scopes", scopes: [] },
        { name: "no scopes at all" },
        {
          name: "past",
          scopes: ["title:issue"],
          expiresAt: new Date(api.now().getTime() - 1000).toISOString(),
        },
        { name: "not a date", scopes: ["title:issue"], expiresAt: "tomorrow" },
      ])
        expectProblem(await newKey(carrier.headers, payload), 400, "validation-error");

      expect((await newKey(carrier.headers, { name: "same-name", scopes: ["title:issue"] })).statusCode).toBe(
        201,
      );
      const duplicate = await newKey(carrier.headers, { name: "same-name", scopes: ["title:issue"] });
      expectProblem(duplicate, 409, "conflict");
      expect(duplicate.body).not.toMatch(/"key"/);

      // A key with an expiry stops when it says.
      const short = await newKey(carrier.headers, {
        name: "short-lived",
        scopes: ["title:issue"],
        expiresAt: new Date(api.now().getTime() + 60_000).toISOString(),
      });
      const key = short.json<{ key: string }>().key;
      expect(
        (await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(key) })).statusCode,
      ).toBe(200);
      api.advance(60_000);
      expectProblem(
        await call(app, { method: "POST", url: "/v1/test/issue", headers: bearer(key) }),
        401,
        "unauthenticated",
      );
    });

    it("does not let an API key manage API keys", async () => {
      await start();
      expectProblem(
        await call(app, { method: "GET", url: "/v1/api-keys", headers: bearer(bankKey()) }),
        403,
        "forbidden",
      );
      expectProblem(await newKey(bearer(carrierKey())), 403, "forbidden");
    });

    it("privileged_actions_write_audit_log", async () => {
      await start({ DEMO_MODE: "true" });
      const from = (await auditRows(seeded)).length;
      const address = freshAddress();

      // A failed sign-in, a sign-in, a key made and revoked, a refusal, a sign-out, a demo sign-in.
      await app.inject({
        method: "POST",
        url: "/v1/auth/sign-in",
        headers: { origin: WEB },
        payload: { email: EMAIL.carrier, password: "not-the-right-password" },
        remoteAddress: address,
      });
      const carrier = await signIn(app, EMAIL.carrier);
      const key = (await newKey(carrier.headers, { name: "audited", scopes: ["title:issue"] })).json<{
        id: string;
        key: string;
      }>();
      await call(app, { method: "POST", url: `/v1/api-keys/${key.id}/revoke`, headers: carrier.headers });
      await call(app, { method: "POST", url: "/v1/test/lookup", headers: carrier.headers });
      await call(app, { method: "POST", url: "/v1/auth/sign-out", headers: carrier.headers });
      const demo = (await call(app, { method: "GET", url: "/v1/auth/demo-users" })).json<
        { id: string; role: string }[]
      >();
      await call(app, {
        method: "POST",
        url: "/v1/auth/demo-sign-in",
        headers: { origin: WEB },
        payload: { userId: demo[0]?.id },
      });

      const rows = (await auditRows(seeded)).slice(from);
      const user = carrier.session.user.id;
      const organisation = carrier.session.organisation.id;
      expect(rows.map((row) => [row.action, row.outcome, row.actor_type, row.actor_id])).toEqual([
        ["auth.sign-in", "denied", "system", null],
        ["auth.sign-in", "success", "user", user],
        ["api-key.create", "success", "user", user],
        ["api-key.revoke", "success", "user", user],
        ["access.denied", "denied", "user", user],
        ["auth.sign-out", "success", "user", user],
        ["auth.demo-sign-in", "success", "user", demo[0]?.id],
      ]);
      // A failed sign-in records the email's domain and nothing else of it.
      expect(rows[0]?.details).toEqual({ emailDomain: "demo.clearshade.test" });
      expect(rows[2]).toMatchObject({
        target_type: "api_key",
        target_id: key.id,
        organisation_id: organisation,
        details: { name: "audited", role: "carrier", scopes: ["title:issue"] },
      });
      expect(rows[3]).toMatchObject({ target_type: "api_key", target_id: key.id });
      for (const row of rows) expect(row.request_id).toMatch(/^[0-9a-f-]{36}$/);

      const text = JSON.stringify(rows);
      expect(text).not.toContain(key.key);
      expect(text).not.toContain(carrier.token);
      expect(text).not.toContain(carrier.csrf);
      expect(text).not.toContain("not-the-right-password");
      expect(text).not.toContain(EMAIL.carrier);
    });
  });

  it("refuses a body it will not read before reading it: no credentials, no megabyte", async () => {
    await start();
    app.post(
      "/v1/test/big",
      { config: { permission: "title:issue" }, schema: { body: z.object({ filler: z.string() }) } },
      () => ({ read: true }),
    );
    const big = JSON.stringify({ filler: "x".repeat(2 * 1024 * 1024) });
    // Refused for who is asking (401), not for the size of what was sent (413).
    const response = await call(app, {
      method: "POST",
      url: "/v1/test/big",
      headers: { "content-type": "application/json", origin: WEB },
      payload: big,
    });
    expectProblem(response, 401, "unauthenticated");
  });
});
