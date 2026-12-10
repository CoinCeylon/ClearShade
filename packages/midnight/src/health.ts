import type { MidnightNetworkConfig } from "./config.js";
import type { Fetch } from "./indexer.js";

/*
 * Reachability of the three services a bank node needs for Midnight, for its /readyz (#29,
 * step 9; DESIGN §13). It never throws and never retries: it reports what it found.
 */

export type Reachability = {
  reachable: boolean;
  /** One short sentence: what answered, or why nothing did. No URL with a token, no secret. */
  detail: string;
};

export type MidnightHealth = {
  /** True when all three services answered and the wallet, if one was asked about, is synced. */
  ok: boolean;
  indexer: Reachability & { blockHeight?: number };
  node: Reachability;
  proofServer: Reachability;
  /** Absent when no wallet was asked about (a read-only caller has none). */
  wallet?: { synced: boolean; detail: string };
};

export type HealthOptions = {
  fetch?: Fetch;
  timeoutMs?: number;
  /** Says whether the caller's wallet has caught up with the chain. */
  walletSynced?: () => Promise<boolean>;
};

const why = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "no answer in time"
    : "no connection";

export async function checkMidnight(
  config: Pick<MidnightNetworkConfig, "indexer" | "node" | "proofServer">,
  { fetch: fetcher = fetch, timeoutMs = 5_000, walletSynced }: HealthOptions = {},
): Promise<MidnightHealth> {
  const post = (url: string, body: unknown) =>
    fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

  const indexer = async (): Promise<MidnightHealth["indexer"]> => {
    try {
      const response = await post(config.indexer, { query: "query { block { height } }" });
      if (!response.ok) return { reachable: false, detail: `the indexer answered HTTP ${response.status}` };
      const payload = (await response.json()) as { data?: { block?: { height?: unknown } | null } | null };
      const height = payload.data?.block?.height;
      return typeof height === "number"
        ? { reachable: true, detail: `the indexer is at block ${height}`, blockHeight: height }
        : { reachable: false, detail: "the indexer answered without a latest block" };
    } catch (error) {
      return { reachable: false, detail: `the indexer: ${why(error)}` };
    }
  };

  // For the node and the proof server any HTTP answer counts: it shows the service is up.
  const answers = async (name: string, request: () => Promise<Response>): Promise<Reachability> => {
    try {
      const response = await request();
      return { reachable: true, detail: `${name} answered (HTTP ${response.status})` };
    } catch (error) {
      return { reachable: false, detail: `${name}: ${why(error)}` };
    }
  };

  const wallet = async (): Promise<MidnightHealth["wallet"]> => {
    if (walletSynced === undefined) return undefined;
    try {
      const synced = await walletSynced();
      return { synced, detail: synced ? "the wallet is synced" : "the wallet is still syncing" };
    } catch {
      return { synced: false, detail: "the wallet's state could not be read" };
    }
  };

  const [indexerResult, node, proofServer, walletResult] = await Promise.all([
    indexer(),
    answers("the node", () =>
      post(config.node, { jsonrpc: "2.0", id: 1, method: "system_health", params: [] }),
    ),
    answers("the proof server", () =>
      fetcher(config.proofServer, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }),
    ),
    wallet(),
  ]);

  return {
    ok: indexerResult.reachable && node.reachable && proofServer.reachable && (walletResult?.synced ?? true),
    indexer: indexerResult,
    node,
    proofServer,
    ...(walletResult ? { wallet: walletResult } : {}),
  };
}
