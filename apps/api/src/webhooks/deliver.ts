/*
 * Sends due webhook deliveries (issue #58). One row is locked, posted, then marked. A second
 * worker skips a row the first still holds. The body that is signed is the body that is sent.
 */
import { signWebhook } from "@clearshade/shared";
import { and, eq, sql } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { events, webhookEndpoints, webhookOutbox } from "../db/schema.js";
import { nextWebhookAttempt, WEBHOOK_DEAD_AFTER } from "./schedule.js";
import { openWebhookSecret } from "./secret.js";
import { webhookTarget, type Lookup } from "./ssrf.js";

type Log = { warn: (obj: Record<string, unknown>, msg: string) => void };

export type DeliveryDeps = {
  db: Db;
  masterKey: Buffer | undefined;
  log: Log;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  lookup?: Lookup;
  /** Allows http://localhost, the same rule as registration. */
  demoMode?: boolean;
  limit?: number;
};

const TIMEOUT_MS = 5_000;

/** The same cursor the event feed uses: the event id in decimal, as base64url. */
const eventCursor = (id: bigint): string => Buffer.from(id.toString(10)).toString("base64url");

function payload(row: {
  id: bigint;
  type: string;
  occurredAt: Date;
  titleId: string | null;
  data: unknown;
}): string {
  return JSON.stringify({
    cursor: eventCursor(row.id),
    type: row.type,
    occurredAt: row.occurredAt.toISOString(),
    titleId: row.titleId,
    data: row.data,
  });
}

/** Posts one signed body. Does not follow a redirect. */
export async function postWebhook(
  url: string,
  rawBody: string,
  eventId: string,
  signature: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number; error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "clearshade-event-id": eventId,
        "clearshade-signature": signature,
      },
      body: rawBody,
      redirect: "manual",
      signal: controller.signal,
    });
    const status = response.status;
    if (status >= 200 && status < 300) return { ok: true, status, error: "ok" };
    return { ok: false, status, error: `http-${status}` };
  } catch {
    return { ok: false, status: 0, error: "timeout" };
  } finally {
    clearTimeout(timer);
  }
}

export async function deliverDueWebhooks(
  deps: DeliveryDeps,
): Promise<{ delivered: number; failed: number; dead: number }> {
  const report = { delivered: 0, failed: 0, dead: 0 };
  const masterKey = deps.masterKey;
  if (masterKey === undefined) return report;
  const now = deps.now ?? (() => new Date());
  const fetchImpl = deps.fetchImpl ?? fetch;
  const lookup =
    deps.lookup ??
    (async (host: string) => {
      const { lookup: resolve } = await import("node:dns/promises");
      const found = await resolve(host, { all: true });
      return found.map((record) => record.address);
    });
  const limit = deps.limit ?? 50;

  for (let n = 0; n < limit; n++) {
    const moved = await deps.db.transaction(async (tx) => {
      const claimed = await tx.execute<{ id: string }>(sql`
        select id::text as id from webhook_outbox
        where status = 'pending' and next_attempt_at <= ${now()}
        order by id
        for update skip locked
        limit 1
      `);
      const id = claimed.rows[0]?.id;
      if (id === undefined) return false;
      const [row] = await tx
        .select({
          outboxId: webhookOutbox.id,
          attempts: webhookOutbox.attempts,
          eventId: events.id,
          type: events.type,
          occurredAt: events.createdAt,
          titleId: events.titleId,
          data: events.data,
          url: webhookEndpoints.url,
          secretCiphertext: webhookEndpoints.secretCiphertext,
          secretWrappedKey: webhookEndpoints.secretWrappedKey,
          previousCiphertext: webhookEndpoints.previousCiphertext,
          previousWrappedKey: webhookEndpoints.previousWrappedKey,
          previousUntil: webhookEndpoints.previousUntil,
          active: webhookEndpoints.active,
        })
        .from(webhookOutbox)
        .innerJoin(events, eq(events.id, webhookOutbox.eventId))
        .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookOutbox.endpointId))
        .where(eq(webhookOutbox.id, BigInt(id)));
      if (row === undefined || !row.active) {
        await tx
          .update(webhookOutbox)
          .set({ status: "dead", lastError: "endpoint-gone" })
          .where(eq(webhookOutbox.id, BigInt(id)));
        report.dead += 1;
        deps.log.warn({ alert: "webhook-dead-letter", outboxId: id }, "webhook delivery dropped");
        return true;
      }
      const target = await webhookTarget(row.url, deps.demoMode === true, lookup);
      const body = payload({
        id: row.eventId,
        type: row.type,
        occurredAt: row.occurredAt,
        titleId: row.titleId,
        data: row.data,
      });
      let secret: Buffer;
      let previous: Buffer | undefined;
      try {
        secret = await openWebhookSecret(masterKey, {
          ciphertext: row.secretCiphertext,
          wrappedKey: row.secretWrappedKey,
        });
        previous =
          row.previousCiphertext !== null &&
          row.previousWrappedKey !== null &&
          row.previousUntil !== null &&
          row.previousUntil.getTime() > now().getTime()
            ? await openWebhookSecret(masterKey, {
                ciphertext: row.previousCiphertext,
                wrappedKey: row.previousWrappedKey,
              })
            : undefined;
      } catch {
        await tx
          .update(webhookOutbox)
          .set({ status: "dead", lastError: "unreadable" })
          .where(eq(webhookOutbox.id, row.outboxId));
        report.dead += 1;
        deps.log.warn({ alert: "webhook-dead-letter", outboxId: id }, "webhook secret could not be read");
        return true;
      }
      const t = Math.floor(now().getTime() / 1000);
      const signature = signWebhook(secret, body, t, previous);
      const sent = target.ok
        ? await postWebhook(target.url.href, body, eventCursor(row.eventId), signature, fetchImpl)
        : { ok: false, status: 0, error: "refused" };
      if (sent.ok) {
        await tx
          .update(webhookOutbox)
          .set({ status: "delivered", deliveredAt: now(), lastStatus: sent.status, lastError: null })
          .where(eq(webhookOutbox.id, row.outboxId));
        report.delivered += 1;
        return true;
      }
      const attempts = row.attempts + 1;
      const next = nextWebhookAttempt(attempts, now().getTime(), Math.random());
      await tx
        .update(webhookOutbox)
        .set({
          status: next.status,
          attempts,
          nextAttemptAt: next.nextAttemptAt,
          lastStatus: sent.status || null,
          lastError: sent.error.slice(0, 40),
        })
        .where(and(eq(webhookOutbox.id, row.outboxId), eq(webhookOutbox.status, "pending")));
      if (next.status === "dead" || attempts >= WEBHOOK_DEAD_AFTER) {
        report.dead += 1;
        deps.log.warn({ alert: "webhook-dead-letter", outboxId: id }, "webhook delivery gave up");
      } else report.failed += 1;
      return true;
    });
    if (!moved) break;
  }
  return report;
}
