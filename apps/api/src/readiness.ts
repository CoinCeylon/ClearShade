/*
 * The real readiness checks behind GET /readyz (plugins/health.ts). Each one resolves if the
 * dependency answers and rejects if it does not. The route gives each 2 seconds and reports names
 * only, so the errors thrown here are never shown to a caller.
 *
 *   database         `select 1` on the pool
 *   koios            GET  {KOIOS_URL}/tip
 *   proofServer      GET  {PROOF_SERVER_URL}/health   (answers {"status":"ok",…}; seen on proof server 9.0.2)
 *   midnightIndexer  POST {MIDNIGHT_INDEXER_URL}  {"query":"{ __typename }"}
 */
import type { Config } from "./config.js";
import type { Queryable } from "./db/pool.js";
import type { ReadinessChecks } from "./plugins/health.js";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

class NotReady extends Error {
  readonly code: string;
  constructor(code: string) {
    super("dependency not ready");
    this.name = "NotReady";
    this.code = code;
  }
}

type UpstreamConfig = Pick<
  Config,
  "KOIOS_URL" | "KOIOS_API_TOKEN" | "PROOF_SERVER_URL" | "MIDNIGHT_INDEXER_URL"
>;

export function createReadinessChecks(
  config: UpstreamConfig,
  pool: Queryable,
  fetchImpl: FetchLike = fetch,
): ReadinessChecks {
  const get = async (url: string, headers: Record<string, string>, signal: AbortSignal) => {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal,
    });
    if (!response.ok) throw new NotReady(`HTTP_${response.status}`);
  };

  return {
    database: async () => {
      await pool.query("select 1");
    },

    koios: (signal) =>
      get(
        `${config.KOIOS_URL}/tip`,
        config.KOIOS_API_TOKEN === undefined ? {} : { authorization: `Bearer ${config.KOIOS_API_TOKEN}` },
        signal,
      ),

    proofServer: (signal) => get(`${config.PROOF_SERVER_URL}/health`, {}, signal),

    midnightIndexer: async (signal) => {
      const response = await fetchImpl(config.MIDNIGHT_INDEXER_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query: "{ __typename }" }),
        signal,
      });
      if (!response.ok) throw new NotReady(`HTTP_${response.status}`);
      const answer = (await response.json()) as { data?: { __typename?: unknown } } | null;
      if (typeof answer?.data?.__typename !== "string") throw new NotReady("NO_GRAPHQL_ANSWER");
    },
  };
}
