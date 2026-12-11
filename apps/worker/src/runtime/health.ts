/*
 * The worker's two health addresses, on WORKER_HEALTH_PORT (issue #33, step 1).
 *
 *   GET /healthz   200 while the process is up. Checks nothing else.
 *   GET /readyz    200 when the database answers, the queue is started and the worker is not
 *                  stopping; 503 naming what is not ready. It also says what the indexer covers:
 *                  `titles: "not-deployed"` while the deployment file has no title validator.
 *
 * Nothing else is served, and nothing here reads a request body.
 */
import { createServer, type Server } from "node:http";

import type { IndexerReport } from "../indexer/run.js";

export type Readiness = {
  /** Whether the database answers now. */
  database(): Promise<boolean>;
  queueStarted(): boolean;
  stopping(): boolean;
  /** What the indexer covers, and what its last run did. */
  indexer(): {
    registry: "indexing" | "not-deployed";
    titles: "indexing" | "not-deployed";
    lastRun: IndexerReport | null;
  };
};

export type ReadyBody = {
  status: "ready" | "not-ready";
  checks: { database: "ok" | "failed"; queue: "ok" | "not-started"; shutdown: "no" | "stopping" };
  indexer: {
    registry: "indexing" | "not-deployed";
    titles: "indexing" | "not-deployed";
    lastRunAt: string | null;
    tipHeight: number | null;
    lastRegistryOutcome: string | null;
  };
};

export async function readiness(state: Readiness): Promise<{ status: 200 | 503; body: ReadyBody }> {
  const database = await state.database().catch(() => false);
  const indexer = state.indexer();
  const checks: ReadyBody["checks"] = {
    database: database ? "ok" : "failed",
    queue: state.queueStarted() ? "ok" : "not-started",
    shutdown: state.stopping() ? "stopping" : "no",
  };
  const ready = checks.database === "ok" && checks.queue === "ok" && checks.shutdown === "no";
  return {
    status: ready ? 200 : 503,
    body: {
      status: ready ? "ready" : "not-ready",
      checks,
      indexer: {
        registry: indexer.registry,
        titles: indexer.titles,
        lastRunAt: indexer.lastRun?.at.toISOString() ?? null,
        tipHeight: indexer.lastRun?.tipHeight ?? null,
        lastRegistryOutcome: indexer.lastRun?.registry ?? null,
      },
    },
  };
}

export function healthServer(state: Readiness): Server {
  return createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(body));
    };
    const path = (request.url ?? "").split("?")[0];
    if (request.method !== "GET" && request.method !== "HEAD")
      return send(405, { status: "method-not-allowed" });
    if (path === "/healthz") return send(200, { status: "ok" });
    if (path === "/readyz") {
      readiness(state).then(
        ({ status, body }) => send(status, body),
        () => send(503, { status: "not-ready" }),
      );
      return;
    }
    send(404, { status: "not-found" });
  });
}
