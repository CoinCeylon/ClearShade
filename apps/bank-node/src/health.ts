/*
 * GET /healthz: the process is up. Touches nothing.
 * GET /readyz:  the six things a bank node depends on, each given 2 seconds, all at once:
 *
 *   database         a query on the bank's own tables (fails until the migrations have run)
 *   platform         GET  {PLATFORM_API_URL}/healthz
 *   koios            GET  {KOIOS_URL}/tip
 *   proofServer      GET  {PROOF_SERVER_URL}/health
 *   midnightIndexer  POST {MIDNIGHT_INDEXER_URL}  {"query":"{ __typename }"}
 *   midnightWallet   the wallet has synced and the registry was joined
 *
 * A 503 names the checks that failed and nothing more: no URL, no key, no upstream error text.
 * A 200 also reports the wallet's DUST and warns when it is below the minimum: the node still
 * works, but its next Midnight transactions may not be paid for.
 */
import type { FastifyInstance } from "fastify";

import type { Queryable } from "./db/client.js";
import { ProblemError } from "./http/errors.js";
import type { MidnightStatus } from "./midnight/client.js";

export const DEPENDENCY_CHECKS = ["database", "platform", "koios", "proofServer", "midnightIndexer"] as const;
export const READINESS_CHECKS = [...DEPENDENCY_CHECKS, "midnightWallet"] as const;
export type DependencyCheckName = (typeof DEPENDENCY_CHECKS)[number];
export type ReadinessCheckName = (typeof READINESS_CHECKS)[number];

/** Resolves if the dependency answers; rejects, or ignores `signal` and runs out of time, if not. */
export type ReadinessCheck = (signal: AbortSignal) => Promise<void>;

export type Readiness = {
  checks: Record<DependencyCheckName, ReadinessCheck>;
  /** The Midnight wallet's state (midnight/client.ts). */
  wallet: () => Promise<MidnightStatus>;
};

export const READINESS_TIMEOUT_MS = 2000;

class NotReady extends Error {
  readonly code: string;
  constructor(code: string) {
    super("dependency not ready");
    this.name = "NotReady";
    this.code = code;
  }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Runs one check with a time limit. Never rejects. */
async function limited<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<Outcome<T>> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    return { ok: true, value: await Promise.race([run(controller.signal), timedOut]) };
  } catch (error) {
    // For the log only: an error code or class name, never a message (it could hold a URL).
    const code = (error as { code?: unknown } | null)?.code;
    const reason =
      error instanceof Error && error.message === "timeout"
        ? "timeout"
        : typeof code === "string"
          ? code
          : error instanceof Error
            ? error.name
            : "error";
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

/** 1 DUST is 10^15 Specks. Six decimal places, as `pnpm midnight:wallet` prints it. */
export function formatDust(specks: bigint): string {
  const unit = 10n ** 15n;
  const fraction = (specks % unit).toString().padStart(15, "0").slice(0, 6);
  return `${specks / unit}.${fraction}`;
}

export type HealthOptions = { readiness: Readiness; timeoutMs?: number };

export function healthPlugin(
  instance: FastifyInstance,
  options: HealthOptions,
  done: (error?: Error) => void,
): void {
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  const { checks, wallet } = options.readiness;

  instance.get("/healthz", { config: { requestLogLevel: "debug" } }, (_request, reply) => {
    void reply.header("cache-control", "no-store");
    return { status: "ok" as const };
  });

  instance.get("/readyz", { config: { requestLogLevel: "debug" } }, async (request, reply) => {
    const [dependencies, walletOutcome] = await Promise.all([
      Promise.all(
        DEPENDENCY_CHECKS.map(async (name) => ({ name, outcome: await limited(checks[name], timeoutMs) })),
      ),
      limited(async () => {
        const status = await wallet();
        if (!status.synced) throw new NotReady(`WALLET_${status.phase.toUpperCase()}`);
        return status;
      }, timeoutMs),
    ]);

    const failed: { name: ReadinessCheckName; reason: string }[] = [];
    for (const { name, outcome } of dependencies)
      if (!outcome.ok) failed.push({ name, reason: outcome.reason });
    if (!walletOutcome.ok) failed.push({ name: "midnightWallet", reason: walletOutcome.reason });

    if (failed.length > 0 || !walletOutcome.ok) {
      for (const check of failed)
        request.log.warn({ check: check.name, reason: check.reason }, "readiness check failed");
      throw new ProblemError("dependency-unavailable", {
        title: "The bank node is not ready",
        detail: `Failing checks: ${failed.map((check) => check.name).join(", ")}.`,
        errors: failed.map((check) => ({ path: check.name, message: "unavailable" })),
      });
    }

    const status = walletOutcome.value;
    const warnings: string[] = [];
    if (status.lowDust) warnings.push("low_dust");
    if (status.dust === null) warnings.push("dust_unknown");
    if (status.member === false) warnings.push("not_a_registry_member");
    if (warnings.length > 0) request.log.warn({ warnings }, "the bank node is ready, with warnings");

    void reply.header("cache-control", "no-store");
    return {
      status: "ready" as const,
      checks: Object.fromEntries(READINESS_CHECKS.map((name) => [name, "ok"])) as Record<
        ReadinessCheckName,
        "ok"
      >,
      midnight: {
        dust: status.dust === null ? null : formatDust(status.dust),
        lowDust: status.lowDust,
        member: status.member,
      },
      warnings,
    };
  });

  done();
}

/* The real checks. */

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type UpstreamAddresses = {
  platformApiUrl: string;
  koiosUrl: string;
  koiosApiToken?: string | undefined;
  proofServerUrl: string;
  midnightIndexerUrl: string;
};

export function createReadinessChecks(
  addresses: UpstreamAddresses,
  pool: Queryable,
  fetchImpl: FetchLike = fetch,
): Record<DependencyCheckName, ReadinessCheck> {
  const get = async (url: string, headers: Record<string, string>, signal: AbortSignal) => {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", ...headers },
      signal,
    });
    if (!response.ok) throw new NotReady(`HTTP_${response.status}`);
  };
  const trimmed = (url: string) => url.replace(/\/+$/, "");

  return {
    // A table of this node's own: the answer is an error until `db:migrate` has run.
    database: async () => {
      await pool.query("select 1 from officers limit 1");
    },

    // No API key: /healthz is public, and a readiness probe must not spend the key's rate limit.
    platform: (signal) => get(`${trimmed(addresses.platformApiUrl)}/healthz`, {}, signal),

    koios: (signal) =>
      get(
        `${trimmed(addresses.koiosUrl)}/tip`,
        addresses.koiosApiToken === undefined ? {} : { authorization: `Bearer ${addresses.koiosApiToken}` },
        signal,
      ),

    proofServer: (signal) => get(`${trimmed(addresses.proofServerUrl)}/health`, {}, signal),

    midnightIndexer: async (signal) => {
      const response = await fetchImpl(addresses.midnightIndexerUrl, {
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
