/*
 * What the check endpoints need from outside the API (#41, #42). Each is an interface with a small
 * real implementation here or in server.ts, and a fake in the tests.
 */
import type { FinancingRequestRef } from "@clearshade/shared";
import { eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { financingRequests } from "../db/schema.js";

/**
 * Hands a new check to the worker's queue: the `ai-check` job of DESIGN §8.5, with `AI_CHECK_RETRY`
 * of @clearshade/shared. The real one is pg-boss (queue.ts); an API that is given no `checkQueue`
 * refuses to start a check rather than leave one queued for ever.
 */
export interface CheckQueue {
  enqueue(checkId: string): Promise<void>;
  /** Closes the queue's connections. Called when the API closes. */
  close?(): Promise<void>;
}

/** The financing requests that reference a check: they decide which bank may read it. */
export interface FinancingRequestLookup {
  referencing(checkId: string): Promise<FinancingRequestRef[]>;
}

/**
 * Reads `financing_requests`. The table exists (#14); the endpoint that writes it is #43. A request
 * counts whatever its status: the exporter chose to show this bank the report when it asked.
 */
export function financingRequestsFromDatabase(db: Db): FinancingRequestLookup {
  return {
    referencing: async (checkId) => {
      const rows = await db
        .select({
          checkId: financingRequests.checkId,
          exporterOrganisationId: financingRequests.exporterOrgId,
          bankOrganisationId: financingRequests.bankOrgId,
        })
        .from(financingRequests)
        .where(eq(financingRequests.checkId, checkId));
      // Found by its check, so each has one. (A request against an invoice has no check.)
      return rows.flatMap((row) => (row.checkId === null ? [] : [{ ...row, checkId: row.checkId }]));
    },
  };
}
