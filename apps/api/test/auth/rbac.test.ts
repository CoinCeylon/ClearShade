import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  decide,
  isPermission,
  KEY_SCOPES,
  PERMISSIONS,
  roleMay,
  ROLES,
  type Caller,
  type Permission,
  type Role,
} from "../../src/auth/rbac.js";
import { testApp } from "../helpers.js";

/*
 * DESIGN §8.3, copied row by row: each action, and the roles with a tick. Kept apart from the
 * matrix in the code on purpose, so that a change to one without the other fails here.
 */
const DESIGN_8_3: [Permission, Role[]][] = [
  // Issue, approve surrender: carrier
  ["title:issue", ["carrier"]],
  ["title:approve-surrender", ["carrier"]],
  // Upload documents, run check, request finance: exporter
  ["document:upload", ["exporter"]],
  // The list of documents on a title: the exporter that holds it (issue #45).
  ["document:read", ["exporter"]],
  ["check:run", ["exporter"]],
  // Read a check report: the exporter that ran it, a bank it asked for finance (issue #42)
  ["check:read", ["exporter", "bank_node"]],
  ["financing:request", ["exporter"]],
  // Read a financing request: the exporter that made it, the bank it is addressed to (issue #43)
  ["financing:read", ["exporter", "bank_node"]],
  // Decline a financing request, with a reason code: the bank it is addressed to (issue #43)
  ["financing:decline", ["bank_node"]],
  // Transfer, list, cancel listing, request surrender: exporter (holder), importer (holder)
  ["title:transfer", ["exporter", "importer"]],
  ["listing:create", ["exporter", "importer"]],
  // §8.3 gives cancelling to the holder and, as "cancel transactions", to the bank node; §5.4 lets
  // anyone cancel an expired listing. One endpoint serves all three (#43).
  ["listing:cancel", ["carrier", "exporter", "importer", "bank_node"]],
  ["title:request-surrender", ["exporter", "importer"]],
  // Buy: importer
  ["listing:buy", ["importer"]],
  // Build pledge, enforce, cancel or release transactions; B/L lookup: bank node
  ["tx:build-pledge", ["bank_node"]],
  ["tx:build-enforce", ["bank_node"]],
  ["tx:build-cancel", ["bank_node"]],
  ["tx:build-release", ["bank_node"]],
  ["bl:lookup", ["bank_node"]],
  // Manage members: admin
  ["member:manage", ["admin"]],
  // Manage own organisation's API keys: carrier, exporter, importer (org admin), admin
  ["api-key:manage-own", ["carrier", "exporter", "importer", "admin"]],
  // Any organisation's keys: the platform admin (issue #15)
  ["api-key:manage", ["admin"]],
  // Verify a title: everyone, the public included
  ["title:verify", ["carrier", "exporter", "importer", "bank_node", "admin", "public"]],
  // Not a row of §8.3. §8.2 names the callers of GET /v1/events: organisations and bank nodes (issue #33).
  ["events:read", ["carrier", "exporter", "importer", "bank_node", "admin"]],
  // Not rows of §8.3 either. §8.2: titles and transactions are read by their parties, and a
  // witness is added by a signer from outside the platform (issue #32).
  ["title:read", ["carrier", "exporter", "importer", "bank_node"]],
  ["tx:read", ["carrier", "exporter", "importer", "bank_node"]],
  ["tx:witness", ["exporter", "importer", "bank_node"]],
  // #43. Listings are read by their parties and approved by the lender's node (§8.2); the pickers
  // and the wallet link are not in §8.3 at all.
  ["listing:read", ["exporter", "importer", "bank_node"]],
  ["listing:approve", ["bank_node"]],
  ["organisation:list", ["carrier", "exporter", "importer"]],
  ["wallet:link", ["exporter", "importer"]],
  ["title:surrender", ["carrier", "exporter", "importer"]],
];

describe("the permission matrix", () => {
  it("rbac_matrix_matches_design_8_3", () => {
    expect(Object.keys(PERMISSIONS).sort()).toEqual(DESIGN_8_3.map(([permission]) => permission).sort());
    expect(ROLES).toEqual(["carrier", "exporter", "importer", "bank_node", "admin", "public"]);
    // Every permission against every role: 32 times 6 answers, each stated above.
    let checked = 0;
    for (const [permission, allowed] of DESIGN_8_3)
      for (const role of ROLES) {
        expect(roleMay(role, permission), `${role} ${permission}`).toBe(allowed.includes(role));
        checked += 1;
      }
    expect(checked).toBe(32 * 6);
  });

  it("gives the public nothing but verifying a title", () => {
    const open = (Object.keys(PERMISSIONS) as Permission[]).filter((permission) =>
      roleMay("public", permission),
    );
    expect(open).toEqual(["title:verify"]);
  });

  it("knows a permission from any other word", () => {
    expect(isPermission("title:issue")).toBe(true);
    for (const word of ["public", "", "title:delete", "toString", "constructor", "__proto__"])
      expect(isPermission(word), word).toBe(false);
  });
});

describe("the decision for a caller", () => {
  const anonymous: Caller = { kind: "public" };
  const user = (role: "carrier" | "exporter" | "importer" | "admin", orgAdmin = false): Caller => ({
    kind: "user",
    role,
    orgAdmin,
  });
  const key = (role: "bank_node" | "carrier", scopes: string[]): Caller => ({
    kind: "api_key",
    role,
    scopes,
  });

  it("lets anyone use a public route and verify a title, with no role and no scope", () => {
    for (const caller of [anonymous, user("exporter"), key("bank_node", [])]) {
      expect(decide(caller, "public")).toEqual({ allowed: true });
      expect(decide(caller, "title:verify")).toEqual({ allowed: true });
    }
  });

  it("tells a caller with no credentials to sign in, and one with the wrong role that it may not", () => {
    expect(decide(anonymous, "title:issue")).toEqual({ allowed: false, reason: "unauthenticated" });
    expect(decide(user("exporter"), "title:issue")).toEqual({ allowed: false, reason: "role" });
    expect(decide(user("carrier"), "title:issue")).toEqual({ allowed: true });
    expect(decide(user("admin"), "title:issue")).toEqual({ allowed: false, reason: "role" });
  });

  it("api_key_scope_enforced: a key needs the permission in its role and in its own scopes", () => {
    expect(decide(key("bank_node", ["bl:lookup"]), "bl:lookup")).toEqual({ allowed: true });
    expect(decide(key("bank_node", ["tx:build-pledge"]), "bl:lookup")).toEqual({
      allowed: false,
      reason: "scope",
    });
    expect(decide(key("bank_node", []), "bl:lookup")).toEqual({ allowed: false, reason: "scope" });
    // A scope cannot give a key what its role does not have.
    expect(decide(key("bank_node", ["title:issue"]), "title:issue")).toEqual({
      allowed: false,
      reason: "role",
    });
    expect(decide(key("carrier", ["title:issue"]), "title:issue")).toEqual({ allowed: true });
    expect(decide(key("carrier", ["api-key:manage-own"]), "api-key:manage-own")).toEqual({ allowed: true });
  });

  it("lets only an organisation's admin, or the platform admin, manage its own keys", () => {
    for (const role of ["carrier", "exporter", "importer"] as const) {
      expect(decide(user(role, false), "api-key:manage-own")).toEqual({
        allowed: false,
        reason: "org-admin",
      });
      expect(decide(user(role, true), "api-key:manage-own")).toEqual({ allowed: true });
      // Being an organisation's admin gives nothing over other organisations.
      expect(decide(user(role, true), "api-key:manage")).toEqual({ allowed: false, reason: "role" });
    }
    expect(decide(user("admin", false), "api-key:manage-own")).toEqual({ allowed: true });
    expect(decide(user("admin", false), "api-key:manage")).toEqual({ allowed: true });
  });

  it("offers a key only scopes its role can use, or that later endpoints define", () => {
    const later: string[] = [];
    for (const role of ["bank_node", "carrier"] as const)
      for (const scope of KEY_SCOPES[role])
        expect(
          later.includes(scope) || (isPermission(scope) && roleMay(role, scope)),
          `${role} ${scope}`,
        ).toBe(true);
  });
});

describe("routes", () => {
  it("every_route_declares_a_permission", async () => {
    const { app } = await testApp();
    await app.ready();
    const declared = app.routePermissions
      // HEAD routes are made by Fastify from the GET routes, with the same configuration.
      .filter((route) => route.method !== "HEAD")
      .map((route) => `${route.method} ${route.url} ${route.permission}`);
    // Every /v1 path in the OpenAPI document is one of them: none was registered another way.
    const document = app.swagger() as { paths: Record<string, Record<string, unknown>> };
    for (const [path, methods] of Object.entries(document.paths)) {
      if (!path.startsWith("/v1/")) continue;
      for (const method of Object.keys(methods)) {
        const url = path.replace(/\{(\w+)\}/g, ":$1");
        expect(
          declared.some((entry) => entry.startsWith(`${method.toUpperCase()} ${url} `)),
          `${method} ${path}`,
        ).toBe(true);
      }
    }
    expect(declared.sort()).toEqual([
      "DELETE /v1/webhook-endpoints/:id api-key:manage-own",
      "GET /v1/admin/audit-log member:manage",
      "GET /v1/admin/health member:manage",
      "GET /v1/admin/members member:manage",
      "GET /v1/admin/midnight-members member:manage",
      "GET /v1/api-keys api-key:manage-own",
      "GET /v1/auth/session public",
      "GET /v1/banks organisation:list",
      "GET /v1/bl-lookup bl:lookup",
      "GET /v1/checker-key public",
      "GET /v1/checks check:read",
      "GET /v1/checks/:id check:read",
      "GET /v1/events events:read",
      "GET /v1/financing-requests financing:read",
      "GET /v1/financing-requests/:id financing:read",
      "GET /v1/listings listing:read",
      "GET /v1/listings/:id listing:read",
      "GET /v1/listings/:id/release-transaction tx:read",
      "GET /v1/me/wallet wallet:link",
      "GET /v1/organisations organisation:list",
      "GET /v1/ping public",
      "GET /v1/titles title:read",
      "GET /v1/titles/:id title:read",
      "GET /v1/titles/:id/documents document:read",
      "GET /v1/transactions/:id tx:read",
      "GET /v1/webhook-endpoints api-key:manage-own",
      "POST /v1/api-keys api-key:manage-own",
      "POST /v1/api-keys/:id/revoke api-key:manage-own",
      "POST /v1/auth/sign-in public",
      "POST /v1/auth/sign-out public",
      "POST /v1/financing-requests financing:request",
      "POST /v1/financing-requests/:id/decline financing:decline",
      "POST /v1/listings/:id/approve listing:approve",
      "POST /v1/listings/:id/buy-transaction listing:buy",
      "POST /v1/listings/:id/cancel listing:cancel",
      "POST /v1/listings/:id/confirm-funds listing:create",
      "POST /v1/listings/:id/release-transaction tx:build-release",
      "POST /v1/me/wallet wallet:link",
      "POST /v1/me/wallet/challenge wallet:link",
      "POST /v1/titles title:issue",
      "POST /v1/titles/:id/checks check:run",
      "POST /v1/titles/:id/documents document:upload",
      "POST /v1/titles/:id/enforce-transactions tx:build-enforce",
      "POST /v1/titles/:id/listings listing:create",
      "POST /v1/titles/:id/pledge-transactions tx:build-pledge",
      "POST /v1/titles/:id/release-pledge-transactions tx:build-release",
      "POST /v1/titles/:id/surrender title:surrender",
      "POST /v1/titles/:id/surrender-transaction title:request-surrender",
      "POST /v1/titles/:id/transfer title:transfer",
      "POST /v1/transactions/:id/witnesses tx:witness",
      "POST /v1/webhook-endpoints api-key:manage-own",
      "POST /v1/webhook-endpoints/:id/rotate-secret api-key:manage-own",
    ]);
    await app.close();
  });

  it("refuses to start with a /v1 route that declares no permission, or one that does not exist", async () => {
    const { app } = await testApp();
    expect(() => app.get("/v1/unguarded", () => ({ open: true }))).toThrow(
      'Route GET /v1/unguarded declares no permission. Add config: { permission: "…" } (or "public").',
    );
    expect(() => app.post("/v1/titles", { config: {} }, () => ({}))).toThrow(/declares no permission/);
    expect(() =>
      app.get("/v1/typo", { config: { permission: "title:isue" as Permission } }, () => ({})),
    ).toThrow(/not in the matrix: title:isue/);
    // Outside /v1 (health, the docs, a test's own route) nothing is required.
    expect(() => app.get("/elsewhere", () => ({}))).not.toThrow();
    expect(() => app.get("/v1x/also-elsewhere", () => ({}))).not.toThrow();
    await app.close();
  });

  it("refuses to start with an idempotent route that the public may call", async () => {
    const { app } = await testApp();
    for (const permission of ["public", "title:verify"] as const)
      expect(() =>
        app.post(
          `/v1/${permission.replace(":", "-")}`,
          { config: { permission, idempotent: true } },
          () => ({}),
        ),
      ).toThrow(/is idempotent but public/);
    expect(() =>
      app.post(
        "/v1/pledges",
        { config: { permission: "tx:build-pledge", idempotent: true }, schema: { body: z.object({}) } },
        () => ({}),
      ),
    ).not.toThrow();
    await app.close();
  });
});
