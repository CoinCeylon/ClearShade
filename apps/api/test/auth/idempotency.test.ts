import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import type { App } from "../../src/app.js";
import { readIdempotencyKey, requestHash } from "../../src/auth/idempotency.js";
import { ProblemError } from "../../src/errors.js";
import { runMaintenance } from "../../src/maintenance.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  authApp,
  auditRows,
  bearer,
  call,
  EMAIL,
  seededDatabase,
  signIn,
  type AuthApp,
  type Seeded,
  type SignedIn,
} from "./harness.js";

const found = await findTestDatabase();
const DAY = 24 * 60 * 60 * 1000;

describe("the request hash", () => {
  const base = {
    method: "POST",
    route: "/v1/titles/:id/transfer",
    params: { id: "a" },
    query: {},
    body: { to: "x", note: "y" },
  };

  it("is the same for the same request, whatever order its members come in", () => {
    expect(requestHash(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(requestHash({ ...base, body: { note: "y", to: "x" } })).toBe(requestHash(base));
    expect(requestHash({ ...base, body: { to: "x", note: "y", unset: undefined } })).toBe(requestHash(base));
  });

  it("differs when the method, the route, a path parameter, the query or the body differs", () => {
    const others = [
      { ...base, method: "PUT" },
      { ...base, route: "/v1/titles/:id/surrender" },
      { ...base, params: { id: "b" } },
      { ...base, query: { dryRun: "1" } },
      { ...base, body: { to: "x", note: "z" } },
      { ...base, body: { to: "x" } },
      { ...base, body: null },
    ];
    const hashes = new Set([requestHash(base), ...others.map((other) => requestHash(other))]);
    expect(hashes.size).toBe(others.length + 1);
  });
});

describe("the Idempotency-Key header", () => {
  const slug = (header: string | string[] | undefined) => {
    try {
      readIdempotencyKey(header);
    } catch (error) {
      return error instanceof ProblemError ? error.slug : "other";
    }
    return "accepted";
  };

  it("is required, and is 1 to 255 printable ASCII characters", () => {
    expect(slug(undefined)).toBe("idempotency-key-required");
    expect(slug("")).toBe("idempotency-key-required");
    for (const key of ["a", "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c", "x".repeat(255), "with space ~!"])
      expect(slug(key), key).toBe("accepted");
    for (const key of ["x".repeat(256), "tab\there", "line\nbreak", "ünïcödé", "nul\u0000", ["a", "b"]])
      expect(slug(key), String(key)).toBe("validation-error");
  });
});

describe.skipIf(!found.ok)("idempotent routes", () => {
  let seeded: Seeded;
  let api: AuthApp;
  let app: App;
  let carrier: SignedIn;
  let runs: number;
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;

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

  /** The API with one idempotent route that counts how often its handler really runs. */
  async function start() {
    api = await authApp(seeded);
    app = api.app;
    runs = 0;
    app.withTypeProvider<ZodTypeProvider>().post(
      "/v1/test/titles/:id/build",
      {
        config: { permission: "title:issue", idempotent: true },
        schema: {
          params: z.strictObject({ id: z.string() }),
          body: z.strictObject({
            to: z.string(),
            fail: z.enum(["no", "conflict", "crash", "wait"]).default("no"),
          }),
        },
      },
      async (request, reply) => {
        runs += 1;
        if (request.body.fail === "conflict") throw new ProblemError("conflict", { detail: `run ${runs}` });
        if (request.body.fail === "crash") throw new Error("the handler crashed");
        if (request.body.fail === "wait") {
          entered?.();
          await new Promise<void>((resolve) => (release = resolve));
        }
        return reply.code(201).send({ transactionId: `tx-${runs}`, to: request.body.to });
      },
    );
    carrier = await signIn(app, EMAIL.carrier);
  }
  const build = (
    key: string | undefined,
    payload: object,
    headers: Record<string, string> = carrier.headers,
    id = "t1",
  ) =>
    call(app, {
      method: "POST",
      url: `/v1/test/titles/${id}/build`,
      headers: { ...headers, ...(key === undefined ? {} : { "idempotency-key": key }) },
      payload,
    });
  const stored = async () =>
    (
      await seeded.database.admin.query<{
        principal: string;
        key: string;
        state: string;
        response_status: number | null;
      }>("select principal, key, state, response_status from idempotency_keys order by key")
    ).rows;

  it("idempotency_key_required", async () => {
    await start();
    const response = await build(undefined, { to: "x" });
    const problem = expectProblem(response, 400, "idempotency-key-required");
    expect(problem.title).toBe("An Idempotency-Key header is required");
    expect(runs).toBe(0);
    expectProblem(await build("", { to: "x" }), 400, "idempotency-key-required");
    expectProblem(await build("x".repeat(256), { to: "x" }), 400, "validation-error");
    expect(runs).toBe(0);
  });

  it("idempotency_same_key_same_body_replays", async () => {
    await start();
    const first = await build("key-replay", { to: "x" });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toEqual({ transactionId: "tx-1", to: "x" });
    expect(first.headers["idempotent-replayed"]).toBeUndefined();

    for (let again = 0; again < 3; again += 1) {
      const replay = await build("key-replay", { to: "x" });
      expect(replay.statusCode).toBe(201);
      expect(replay.json()).toEqual({ transactionId: "tx-1", to: "x" });
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect(replay.headers["content-type"]).toBe("application/json; charset=utf-8");
    }
    // The work was done once.
    expect(runs).toBe(1);
    // The same body with its members in another order is the same request.
    expect((await build("key-replay", { fail: "no", to: "x" })).headers["idempotent-replayed"]).toBe("true");
    expect(runs).toBe(1);
  });

  it("idempotency_same_key_different_body_422", async () => {
    await start();
    expect((await build("key-reuse", { to: "x" })).statusCode).toBe(201);
    const before = (await auditRows(seeded)).length;

    const other = await build("key-reuse", { to: "someone-else" });
    expectProblem(other, 422, "idempotency-key-reused");
    // The same key on another title is another request too.
    expectProblem(
      await build("key-reuse", { to: "x" }, carrier.headers, "t2"),
      422,
      "idempotency-key-reused",
    );
    expect(runs).toBe(1);

    // Recorded, and the first answer is still the answer.
    const rows = (await auditRows(seeded)).slice(before);
    expect(rows.map((row) => [row.action, row.outcome, row.details])).toEqual([
      ["idempotency.key-reused", "denied", { route: "/v1/test/titles/:id/build" }],
      ["idempotency.key-reused", "denied", { route: "/v1/test/titles/:id/build" }],
    ]);
    expect((await build("key-reuse", { to: "x" })).json()).toEqual({ transactionId: "tx-1", to: "x" });
  });

  it("idempotency_concurrent_409", async () => {
    await start();
    const started = new Promise<void>((resolve) => (entered = resolve));
    const first = build("key-concurrent", { to: "x", fail: "wait" });
    await started;

    // The first is still running: the same request again must not run beside it.
    const second = await build("key-concurrent", { to: "x", fail: "wait" });
    expectProblem(second, 409, "idempotency-request-in-progress");
    expect(runs).toBe(1);

    release?.();
    expect((await first).statusCode).toBe(201);
    const after = await build("key-concurrent", { to: "x", fail: "wait" });
    expect(after.statusCode).toBe(201);
    expect(after.headers["idempotent-replayed"]).toBe("true");
    expect(runs).toBe(1);
  });

  it("idempotency_expires_after_24h", async () => {
    await start();
    expect((await build("key-day", { to: "x" })).json()).toEqual({ transactionId: "tx-1", to: "x" });
    api.advance(DAY - 1000);
    // Still within the day: replayed, and another body is still refused.
    expect(
      (await build("key-day", { to: "x" }, (await signIn(app, EMAIL.carrier)).headers)).headers[
        "idempotent-replayed"
      ],
    ).toBe("true");
    api.advance(1000);
    // A day later the key is free: the same key is a new request, even with another body.
    const fresh = await signIn(app, EMAIL.carrier);
    const later = await build("key-day", { to: "someone-else" }, fresh.headers);
    expect(later.statusCode).toBe(201);
    expect(later.headers["idempotent-replayed"]).toBeUndefined();
    expect(later.json()).toEqual({ transactionId: "tx-2", to: "someone-else" });
    expect(runs).toBe(2);
  });

  it("keeps a 4xx answer and forgets a 5xx, so that only a failure of ours can be tried again", async () => {
    await start();
    const refused = await build("key-4xx", { to: "x", fail: "conflict" });
    expect(expectProblem(refused, 409, "conflict").detail).toBe("run 1");
    // The first answer again, member for member: its body still names the first request's ID.
    const again = await build("key-4xx", { to: "x", fail: "conflict" });
    expect(again.statusCode).toBe(409);
    expect(again.headers["content-type"]).toBe("application/problem+json; charset=utf-8");
    expect(again.json()).toEqual(refused.json());
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.headers["x-request-id"]).not.toBe(refused.headers["x-request-id"]);
    expect(runs).toBe(1);

    expectProblem(await build("key-5xx", { to: "x", fail: "crash" }), 500, "internal-error");
    expect((await stored()).map((row) => row.key)).not.toContain("key-5xx");
    expectProblem(await build("key-5xx", { to: "x", fail: "crash" }), 500, "internal-error");
    expect(runs).toBe(3);

    // A request refused before the handler (a body that is not valid) claims nothing.
    expectProblem(await build("key-invalid", { to: 5 }), 400, "validation-error");
    expect((await stored()).map((row) => row.key)).not.toContain("key-invalid");
  });

  it("keeps each caller's keys apart: a person's are theirs, an API key's belong to its organisation", async () => {
    await start();
    const mine = await build("shared-key", { to: "x" });
    expect(mine.json()).toEqual({ transactionId: "tx-1", to: "x" });

    // The same key from the carrier's own system (an API key of the same organisation) is another caller.
    const system = await build(
      "shared-key",
      { to: "from-the-system" },
      bearer(seeded.keys["demo-ocean-line/carrier-simulator"]),
    );
    expect(system.statusCode).toBe(201);
    expect(system.json()).toEqual({ transactionId: "tx-2", to: "from-the-system" });
    expect(system.headers["idempotent-replayed"]).toBeUndefined();

    const rows = (await stored()).filter((row) => row.key === "shared-key");
    expect(rows.map((row) => row.principal).sort()).toEqual(
      [`org:${carrier.session.organisation.id}`, `user:${carrier.session.user.id}`].sort(),
    );
    // A new session of the same person is the same caller.
    const sameUser = await signIn(app, EMAIL.carrier);
    expect((await build("shared-key", { to: "x" }, sameUser.headers)).headers["idempotent-replayed"]).toBe(
      "true",
    );
  });

  it("does not let a caller without the permission learn anything from a key", async () => {
    await start();
    await build("key-private", { to: "x" });
    const exporter = await signIn(app, EMAIL.exporter);
    expectProblem(await build("key-private", { to: "x" }, exporter.headers), 403, "forbidden");
    expectProblem(
      await call(app, {
        method: "POST",
        url: "/v1/test/titles/t1/build",
        headers: { "idempotency-key": "key-private" },
        payload: { to: "x" },
      }),
      401,
      "unauthenticated",
    );
    expect(runs).toBe(1);
  });

  it("removes keys older than a day, and at start-up the ones a dead process left in progress", async () => {
    await start();
    await seeded.database.admin.query("delete from idempotency_keys");
    const hash = "ab".repeat(32);
    const insert = (key: string, state: string, expiresAt: Date) =>
      seeded.database.admin.query(
        "insert into idempotency_keys (principal, key, method, route, request_hash, state, response_status, expires_at) values ('user:x', $1, 'POST', '/v1/x', $2, $3, $4, $5)",
        [key, hash, state, state === "completed" ? 201 : null, expiresAt],
      );
    const now = api.now();
    await insert("old-completed", "completed", new Date(now.getTime() - 1000));
    await insert("fresh-completed", "completed", new Date(now.getTime() + DAY));
    await insert("fresh-in-progress", "in_progress", new Date(now.getTime() + DAY));

    await runMaintenance(seeded.db, now);
    expect((await stored()).map((row) => row.key)).toEqual(["fresh-completed", "fresh-in-progress"]);
    await runMaintenance(seeded.db, now, { atStartUp: true });
    expect((await stored()).map((row) => row.key)).toEqual(["fresh-completed"]);
  });

  it("removes sessions that ended more than a day ago, and no others", async () => {
    await start();
    const live = await signIn(app, EMAIL.exporter);
    const ended = await signIn(app, EMAIL.importer);
    await call(app, { method: "POST", url: "/v1/auth/sign-out", headers: ended.headers });
    const count = async () =>
      Number(
        (await seeded.database.admin.query<{ count: string }>("select count(*) from sessions")).rows[0]
          ?.count,
      );
    const before = await count();

    // Just ended is not yet removed: an ended session is kept for a day.
    await runMaintenance(seeded.db, api.now());
    expect(await count()).toBe(before);
    await runMaintenance(seeded.db, new Date(api.now().getTime() + DAY - 60_000));
    expect(await count()).toBe(before);
    // Well after every session in this database has ended, they are all gone.
    await runMaintenance(seeded.db, new Date(api.now().getTime() + 10 * DAY));
    expect(await count()).toBe(0);
    expect(live.token).not.toBe(ended.token);
  });
});
