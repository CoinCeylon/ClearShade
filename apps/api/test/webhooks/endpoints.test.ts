import { verifyWebhook } from "@clearshade/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDb } from "../../src/db/client.js";
import { appendEvent } from "../../src/events/append.js";
import { deliverDueWebhooks } from "../../src/webhooks/deliver.js";
import { authApp, bearer, call, EMAIL, seededDatabase, signIn, type Seeded } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";

const found = await findTestDatabase();
const MASTER = Buffer.alloc(32, 2);

type Created = { id: string; secret: string };
type Listed = { items: { id: string; url: string; eventTypes: string[]; active: boolean }[] };

describe.skipIf(!found.ok)("webhook endpoints", () => {
  let seeded: Seeded;
  let app: Awaited<ReturnType<typeof authApp>>["app"];
  let logs: Awaited<ReturnType<typeof authApp>>["logs"];

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
    const started = await authApp(seeded, {
      env: { DEMO_MODE: "true", CUSTODY_MASTER_KEY: MASTER.toString("base64") },
    });
    app = started.app;
    logs = started.logs;
  });
  afterAll(async () => {
    await app?.close();
    await seeded?.database.drop();
  });

  const outbox = () =>
    seeded.database.admin.query<{
      status: string;
      attempts: number;
      endpoint_id: string;
      last_error: string | null;
    }>("select status, attempts, endpoint_id::text, last_error from webhook_outbox order by id");

  it("returns the secret once, signs the delivery, and stops after ten failures", async () => {
    const carrier = await signIn(app, EMAIL.carrier);
    const warnings: Record<string, unknown>[] = [];
    const posted: { url: string; body: string; signature: string }[] = [];
    const fetchImpl: typeof fetch = (url, init) => {
      const target = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      const raw = init?.body;
      const body = typeof raw === "string" ? raw : "";
      const signature = new Headers(init?.headers).get("clearshade-signature") ?? "";
      posted.push({ url: target, body, signature });
      return Promise.resolve(new Response(null, { status: target.endsWith("/fail") ? 500 : 204 }));
    };
    const deliver = () =>
      deliverDueWebhooks({
        db: seeded.db,
        masterKey: MASTER,
        demoMode: true,
        log: { warn: (obj) => warnings.push(obj) },
        fetchImpl,
        lookup: () => Promise.resolve(["203.0.113.10"]),
      });

    const created = await call(app, {
      method: "POST",
      url: "/v1/webhook-endpoints",
      headers: carrier.headers,
      payload: { url: "http://127.0.0.1:4400/hooks" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const all = created.json<Created>();
    expect(all.secret.startsWith("whsec_")).toBe(true);
    const firstSecret = Buffer.from(all.secret.slice("whsec_".length), "base64url");

    const filtered = await call(app, {
      method: "POST",
      url: "/v1/webhook-endpoints",
      headers: carrier.headers,
      payload: { url: "http://127.0.0.1:4400/checks", eventTypes: ["check.completed"] },
    });
    expect(filtered.statusCode, filtered.body).toBe(201);
    const onlyChecks = filtered.json<Created>();

    const listed = await call(app, { method: "GET", url: "/v1/webhook-endpoints", headers: carrier.headers });
    expect(listed.statusCode).toBe(200);
    const items = listed.json<Listed>().items;
    expect(items.map((item) => item.id).sort()).toEqual([all.id, onlyChecks.id].sort());
    expect(JSON.stringify(items)).not.toContain("whsec_");
    expect(items.every((item) => !("secret" in item))).toBe(true);
    expect(logs.text).not.toContain(all.secret);

    const refused = await call(app, {
      method: "POST",
      url: "/v1/webhook-endpoints",
      headers: carrier.headers,
      payload: { url: "https://10.0.0.1/hook" },
    });
    expect(refused.statusCode).toBe(400);
    const bank = await call(app, {
      method: "POST",
      url: "/v1/webhook-endpoints",
      headers: bearer(seeded.keys["bank-a/bank-node"]),
      payload: { url: "http://127.0.0.1:4400/bank" },
    });
    expect(bank.statusCode).toBe(403);

    await seeded.db.transaction((tx) =>
      appendEvent(tx, {
        audienceOrgId: carrier.session.organisation.id,
        type: "transaction.submitted",
        data: { n: 1 },
      }),
    );
    const queued = await outbox();
    expect(queued.rows.map((row) => row.endpoint_id)).toEqual([all.id]);

    const first = await deliver();
    expect(first.delivered).toBe(1);
    const signed = posted[0];
    expect(signed).toBeDefined();
    if (signed === undefined) return;
    const sentAt = Number(/^t=(\d+)/.exec(signed.signature)?.[1]);
    expect(verifyWebhook(firstSecret, signed.body, signed.signature, sentAt)).toBe(true);
    expect((await outbox()).rows[0]?.status).toBe("delivered");

    const rotated = await call(app, {
      method: "POST",
      url: `/v1/webhook-endpoints/${all.id}/rotate-secret`,
      headers: carrier.headers,
    });
    expect(rotated.statusCode, rotated.body).toBe(200);
    const nextSecret = Buffer.from(rotated.json<Created>().secret.slice("whsec_".length), "base64url");
    expect(nextSecret.equals(firstSecret)).toBe(false);
    await seeded.database.admin.query(
      "update webhook_endpoints set previous_until = now() + interval '1 day' where id = $1",
      [all.id],
    );

    const failing = await call(app, {
      method: "POST",
      url: "/v1/webhook-endpoints",
      headers: carrier.headers,
      payload: { url: "http://127.0.0.1:4401/fail" },
    });
    expect(failing.statusCode, failing.body).toBe(201);
    const failId = failing.json<Created>().id;

    await seeded.db.transaction((tx) =>
      appendEvent(tx, {
        audienceOrgId: carrier.session.organisation.id,
        type: "transaction.submitted",
        data: { n: 2 },
      }),
    );
    const second = await deliver();
    expect(second.delivered).toBe(1);
    expect(second.failed).toBe(1);
    const dual = posted.find((item) => item.url.endsWith("/hooks") && item.body.includes('"n":2'));
    expect(dual).toBeDefined();
    if (dual !== undefined) {
      const at = Number(/^t=(\d+)/.exec(dual.signature)?.[1]);
      expect(dual.signature.split("v1=").length - 1).toBe(2);
      expect(verifyWebhook(nextSecret, dual.body, dual.signature, at)).toBe(true);
      expect(verifyWebhook(firstSecret, dual.body, dual.signature, at)).toBe(true);
    }
    const failed = (await outbox()).rows.find((row) => row.endpoint_id === failId);
    expect(failed).toMatchObject({ status: "pending", attempts: 1, last_error: "http-500" });

    await seeded.database.admin.query(
      "update webhook_outbox set attempts = 9, next_attempt_at = now() where endpoint_id = $1",
      [failId],
    );
    const last = await deliver();
    expect(last.dead).toBe(1);
    expect(warnings.some((warning) => warning["alert"] === "webhook-dead-letter")).toBe(true);
    expect((await outbox()).rows.find((row) => row.endpoint_id === failId)?.status).toBe("dead");

    const removed = await call(app, {
      method: "DELETE",
      url: `/v1/webhook-endpoints/${onlyChecks.id}`,
      headers: carrier.headers,
    });
    expect(removed.statusCode).toBe(204);
    const missing = await call(app, {
      method: "DELETE",
      url: `/v1/webhook-endpoints/${onlyChecks.id}`,
      headers: carrier.headers,
    });
    expect(missing.statusCode).toBe(404);

    // The check worker writes the feed as its own role, so it must be able to queue a delivery.
    const workerDb = createDb(seeded.database.worker);
    await workerDb.transaction((tx) =>
      appendEvent(tx, {
        audienceOrgId: carrier.session.organisation.id,
        type: "transaction.submitted",
        data: { n: 3 },
      }),
    );
    const queuedByWorker = await outbox();
    expect(queuedByWorker.rows.filter((row) => row.status === "pending").length).toBeGreaterThan(0);
  });

  it("refuses to store a secret when no master key is set", async () => {
    const started = await authApp(seeded, { env: { DEMO_MODE: "true" } });
    try {
      const carrier = await signIn(started.app, EMAIL.carrier);
      const response = await call(started.app, {
        method: "POST",
        url: "/v1/webhook-endpoints",
        headers: carrier.headers,
        payload: { url: "http://127.0.0.1:4400/hooks" },
      });
      expect(response.statusCode).toBe(503);
    } finally {
      await started.app.close();
    }
  });
});
