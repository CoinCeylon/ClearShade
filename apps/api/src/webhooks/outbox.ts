/*
 * A delivery row is written in the same transaction as the event it carries (issue #58). No
 * endpoint, or a rolled-back event, means no row.
 */
import { and, eq, inArray } from "drizzle-orm";

import type { DbTransaction } from "../db/client.js";
import { webhookEndpoints, webhookOutbox } from "../db/schema.js";

export async function enqueueWebhookDeliveries(
  tx: DbTransaction,
  written: { id: bigint; audienceOrgId: string; type: string }[],
): Promise<void> {
  if (written.length === 0) return;
  const organisations = [...new Set(written.map((event) => event.audienceOrgId))];
  const endpoints = await tx
    .select({
      id: webhookEndpoints.id,
      organisationId: webhookEndpoints.organisationId,
      eventTypes: webhookEndpoints.eventTypes,
    })
    .from(webhookEndpoints)
    .where(and(inArray(webhookEndpoints.organisationId, organisations), eq(webhookEndpoints.active, true)));
  const rows = written.flatMap((event) =>
    endpoints
      .filter(
        (endpoint) =>
          endpoint.organisationId === event.audienceOrgId &&
          (endpoint.eventTypes.length === 0 || endpoint.eventTypes.includes(event.type)),
      )
      .map((endpoint) => ({ eventId: event.id, endpointId: endpoint.id })),
  );
  if (rows.length > 0) await tx.insert(webhookOutbox).values(rows);
}
