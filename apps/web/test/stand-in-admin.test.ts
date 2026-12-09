// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { GET } from "@/app/mock-api/[...path]/route";
import { AUDIT_PAGE_SIZE } from "@/app/mock-api/admin";
import { resetStore } from "@/app/mock-api/store";
import { readAdminRegistry } from "@/lib/admin/registry";
import {
  AuditPageSchema,
  HealthSchema,
  MemberNameSchema,
  MidnightMembersSchema,
  type AuditEntry,
} from "@/lib/api/admin";

import * as f from "./chain-fixtures";

/*
 * The consortium admin's reads, through the stand-in API as the browser goes: over its routes,
 * with the session cookie, and with each answer read by the schema the pages read it with
 * (issue #57). Above all: every admin call refuses every other role.
 */

const ORIGIN = "http://localhost:3000";
const session = (userId: string) => ({ cookie: `cs_standin_session=${userId}` });
const ADMIN = session("demo-admin");

// The stand-in answers a read at once; a promise all the same, as the browser gets one.
const get = (path: string, headers: Record<string, string> = ADMIN) =>
  Promise.resolve(GET(new NextRequest(`${ORIGIN}/mock-api${path}`, { headers })));
const Problem = z.object({ type: z.string(), status: z.number(), detail: z.string().optional() });

const ADMIN_PATHS = [
  "/v1/admin/members",
  "/v1/admin/midnight-members",
  "/v1/admin/health",
  "/v1/admin/audit-log",
  // A path the stand-in does not have is refused in the same way, so it tells nothing either.
  "/v1/admin/nothing-here",
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetStore();
});
afterEach(() => vi.useRealTimers());

describe("who may read the admin's calls", () => {
  it.each(
    ADMIN_PATHS.flatMap((path) =>
      ["demo-carrier", "demo-exporter", "demo-importer"].map((user) => [path, user]),
    ),
  )("refuses %s to %s", async (path, user) => {
    const response = await get(path, session(user));
    expect(response.status).toBe(403);
    expect(Problem.parse(await response.json()).type).toBe("urn:clearshade:problem:forbidden");
  });

  it.each(ADMIN_PATHS)("refuses %s to someone who is not signed in", async (path) => {
    expect((await get(path, {})).status).toBe(401);
  });

  it.each(ADMIN_PATHS.slice(0, 4))("answers %s to the admin", async (path) => {
    expect((await get(path)).status).toBe(200);
  });

  it("has nothing at an admin path it does not know", async () => {
    expect((await get("/v1/admin/nothing-here")).status).toBe(404);
  });
});

describe("the stand-in's registry", () => {
  /** Reads the registry as the admin's pages do, with the stand-in's route in place of the network. */
  const read = () => {
    vi.stubGlobal("fetch", (input: string) =>
      get(new URL(input, ORIGIN).pathname.replace(/^\/mock-api/, "")),
    );
    return readAdminRegistry(undefined, f.DEPLOYED, true);
  };
  afterEach(() => vi.unstubAllGlobals());

  it("is one the admin's reader accepts: a carrier, three banks, and two of three admins", async () => {
    const registry = await read();
    expect(registry).toMatchObject({ state: "ok", source: "stand-in", chain: null });
    if (registry.state !== "ok") return;
    expect(registry.datum.carriers.map((carrier) => carrier.code)).toEqual(["SOLU"]);
    expect(registry.datum.banks).toHaveLength(3);
    expect(registry.datum.admins).toHaveLength(3);
    expect(registry.datum.threshold).toBe(2);
    expect(registry.token.assetName).toBe("7265676973747279");
    // Every key is one of a kind.
    const keys = [
      ...registry.datum.carriers.map((c) => c.key),
      ...registry.datum.banks,
      ...registry.datum.admins,
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("may be read by any signed-in user, as anyone may read Cardano", async () => {
    expect((await get("/v1/demo/chain/registry", session("demo-exporter"))).status).toBe(200);
    expect((await get("/v1/demo/chain/registry", {})).status).toBe(401);
  });

  it("has a name for every key of the registry, of the right kind", async () => {
    const registry = await read();
    if (registry.state !== "ok") throw new Error("the registry was not read");
    const names = z
      .object({ items: z.array(MemberNameSchema) })
      .parse(await (await get("/v1/admin/members")).json()).items;
    const named = (kind: string) => names.filter((name) => name.kind === kind).map((name) => name.keyHash);
    expect(named("carrier")).toEqual(registry.datum.carriers.map((carrier) => carrier.key));
    expect(named("bank")).toEqual(registry.datum.banks);
    expect(named("admin")).toEqual(registry.datum.admins);
    expect(names.find((name) => name.kind === "carrier")?.name).toBe("Serendib Ocean Lines");
  });
});

describe("the Midnight members and health", () => {
  it("lists leaves in the shape the page reads, one of them removed", async () => {
    const members = MidnightMembersSchema.parse(await (await get("/v1/admin/midnight-members")).json());
    expect(members.network).toBe("preview");
    expect(members.leaves.map((leaf) => leaf.index)).toEqual([0, 1, 2]);
    const removed = members.leaves.filter((leaf) => leaf.removed);
    expect(removed.map((leaf) => leaf.leafHash)).toEqual(["0".repeat(64)]);
    // A current member's leaf is never the zero leaf.
    expect(members.leaves.filter((leaf) => !leaf.removed).every((leaf) => !/^0+$/.test(leaf.leafHash))).toBe(
      true,
    );
  });

  it("reports health in the shape the page reads", async () => {
    const health = HealthSchema.parse(await (await get("/v1/admin/health")).json());
    expect(health.dependencies.map((dependency) => dependency.name)).toEqual([
      "Database",
      "Blockfrost",
      "Proof server",
      "Midnight indexer",
    ]);
    expect(
      health.feeSponsor && BigInt(health.feeSponsor.lovelace) > BigInt(health.feeSponsor.lowBelowLovelace),
    ).toBe(true);
    expect(health.indexer && health.indexer.tip - health.indexer.lastIndexedBlock).toBe(1);
    // The seeded titles were issued long ago: one of their transactions is the last confirmed.
    expect(health.lastConfirmedTransaction?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(health.lastConfirmedTransaction!.confirmedAt)).toBeLessThanOrEqual(Date.now());
  });
});

describe("the audit log", () => {
  const pageOf = async (query = "") =>
    AuditPageSchema.parse(await (await get(`/v1/admin/audit-log${query}`)).json());
  /** Every entry for a filter, page by page. */
  async function all(filter = ""): Promise<AuditEntry[]> {
    const entries: AuditEntry[] = [];
    let cursor: string | null | undefined;
    do {
      const query = [filter, cursor ? `cursor=${encodeURIComponent(cursor)}` : ""].filter(Boolean).join("&");
      const page = await pageOf(query ? `?${query}` : "");
      // A cursor is given only when there is more to read.
      if (cursor) expect(page.items.length).toBeGreaterThan(0);
      entries.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return entries;
  }

  it("gives a page at a time, newest first, with no entry twice and none left out", async () => {
    const first = await pageOf();
    expect(first.items).toHaveLength(AUDIT_PAGE_SIZE);
    expect(first.nextCursor).toBe(first.items.at(-1)?.id);

    const entries = await all();
    expect(entries.length).toBeGreaterThan(AUDIT_PAGE_SIZE);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length);
    const times = entries.map((entry) => Date.parse(entry.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times.every((time) => time <= Date.now())).toBe(true);
  });

  it("holds the issue of each seeded title, with its transaction", async () => {
    const issues = (await all()).filter((entry) => entry.action === "title.issue");
    expect(issues.length).toBeGreaterThan(3);
    expect(
      issues.every((entry) => entry.txHash && entry.transactionId && entry.target?.startsWith("Bill ")),
    ).toBe(true);
    expect(issues[0]?.actor).toEqual({ name: "Nimal Perera", organisation: "Serendib Ocean Lines" });
  });

  it("holds nothing that has not happened yet", async () => {
    // A year earlier, none of the seeded titles is on Cardano yet.
    vi.setSystemTime(Date.now() - 365 * 24 * 3_600_000);
    const entries = await all();
    expect(entries.filter((entry) => entry.action === "title.issue")).toEqual([]);
    expect(entries.every((entry) => Date.parse(entry.at) <= Date.now())).toBe(true);
  });

  it("names what it left out of an entry, and holds no value for it", async () => {
    const refused = (await all()).find((entry) => entry.action === "auth.sign-in.refused");
    expect(refused?.redacted).toEqual(["email", "ip"]);
    expect(JSON.stringify(refused)).not.toMatch(/@|\d+\.\d+\.\d+\.\d+/);
  });

  it.each([
    ["actor=nimal", (entry: AuditEntry) => entry.actor.name === "Nimal Perera"],
    ["organisation=serendib", (entry: AuditEntry) => entry.actor.organisation === "Serendib Ocean Lines"],
    ["action=auth.", (entry: AuditEntry) => entry.action.startsWith("auth.")],
    ["actor=nimal&action=api-key", (entry: AuditEntry) => entry.action.startsWith("api-key.")],
  ])("filters by %s, and by nothing else", async (filter, matches) => {
    const everything = await all();
    const filtered = await all(filter);
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(everything.length);
    expect(filtered.map((entry) => entry.id)).toEqual(everything.filter(matches).map((entry) => entry.id));
  });

  it("filters by day, both ends included", async () => {
    const everything = await all();
    const middle = everything[Math.floor(everything.length / 2)]!;
    const at = Date.parse(middle.at);
    const within = await all(`from=${new Date(at).toISOString()}&to=${new Date(at).toISOString()}`);
    expect(within.map((entry) => entry.id)).toContain(middle.id);
    expect(within.every((entry) => Date.parse(entry.at) === at)).toBe(true);

    const after = await all(`from=${new Date(at + 1).toISOString()}`);
    expect(after.every((entry) => Date.parse(entry.at) > at)).toBe(true);
    const before = await all(`to=${new Date(at - 1).toISOString()}`);
    expect(before.every((entry) => Date.parse(entry.at) < at)).toBe(true);
    expect(after.length + before.length + within.length).toBe(everything.length);
  });

  it("gives an empty page for a filter nothing matches", async () => {
    expect(await pageOf("?actor=nobody-by-this-name")).toEqual({ items: [], nextCursor: null });
  });

  it.each(["?from=yesterday", "?to=never", "?cursor=not-an-entry"])("refuses %s", async (query) => {
    const response = await get(`/v1/admin/audit-log${query}`);
    expect(response.status).toBe(400);
    expect(Problem.parse(await response.json()).type).toBe("urn:clearshade:problem:validation-error");
  });
});
