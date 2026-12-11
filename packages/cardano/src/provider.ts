import {
  BlockfrostProvider,
  KoiosProvider,
  ProviderError,
  YaciProvider,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
} from "@meshsdk/core";

import type { ChainProvider } from "./builders/types.js";
import { koiosTip, latestBlockTip, tipSlot } from "./time.js";

/*
 * The chain as the builders and the services reach it.
 *
 * Preprod is read through Koios, which needs no account (DESIGN §15.1). A service that has a
 * Blockfrost project can put it first: reads then go to Blockfrost and fall back to Koios when
 * Blockfrost answers 5xx or 429, or does not answer in time. Submission and evaluation are never
 * sent to the fallback: they go through the first provider only. The devnet is the local Yaci
 * DevKit.
 *
 * Nothing here reads the environment: the caller passes the settings it read from its own.
 */

export type ChainProviderSettings = {
  /** Preprod: an optional Koios token, which only raises the request limits. */
  koiosToken?: string;
  /** Preprod: a Blockfrost project ID, when the service has one. Never logged. */
  blockfrostProjectId?: string;
  /** Devnet: the Yaci Store API (default http://localhost:8080/api/v1/). */
  yaciStoreUrl?: string;
  /** Devnet: the Yaci admin API (default http://localhost:10000). */
  yaciAdminUrl?: string;
  /** How long a read may take before the fallback is asked, in milliseconds (default 10 s). */
  timeoutMs?: number;
};

/** A provider that reads, submits and evaluates, and knows the tip. */
export type FullChainProvider = ChainProvider & ISubmitter & IEvaluator;

const DEFAULT_TIMEOUT_MS = 10_000;

class ReadTimeout extends Error {
  override name = "ReadTimeout";
}

/**
 * Whether a failed read is the provider being down or busy (5xx, 429, a timeout, a connection
 * that failed), as opposed to an answer: "not found" is an answer, and the fallback is not asked.
 */
export function isOutage(error: unknown): boolean {
  if (error instanceof ReadTimeout) return true;
  if (ProviderError.is(error)) return error.kind === "unavailable" || error.kind === "rateLimited";
  const status = statusOf(error);
  if (status !== undefined) return status === 429 || status >= 500;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return (
      error.name === "AbortError" ||
      error.name === "TimeoutError" ||
      (typeof code === "string" &&
        ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code)) ||
      // What `fetch` throws when no connection could be made.
      (error instanceof TypeError && error.message === "fetch failed")
    );
  }
  return false;
}

/** An HTTP status carried by an error, or by the JSON text some providers throw. */
function statusOf(error: unknown): number | undefined {
  let value: unknown = error;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const status = record.status ?? (record.response as Record<string, unknown> | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

function withTimeout<T>(read: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeout(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([read, expired]).finally(() => clearTimeout(timer));
}

/**
 * A reader whose reads go to `primary` and, when `primary` is down or busy, to `fallback`. Only
 * methods whose names start with `fetch`, and `get`, fall back; anything else (submitting,
 * evaluating) is `primary`'s alone. An error that is an answer is thrown as it is.
 */
export function withReadFallback<P extends IFetcher>(
  primary: P,
  fallback: IFetcher,
  options: { timeoutMs?: number; onFallback?: (method: string) => void } = {},
): P {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Proxy(primary, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (typeof property !== "string" || !(property.startsWith("fetch") || property === "get"))
        return method.bind(target);
      const second: unknown = Reflect.get(fallback, property, fallback);
      return async (...args: unknown[]): Promise<unknown> => {
        try {
          return await withTimeout(Promise.resolve(method.apply(target, args)), timeoutMs);
        } catch (error) {
          if (!isOutage(error) || typeof second !== "function") throw error;
          options.onFallback?.(property);
          return (second as (...rest: unknown[]) => unknown).apply(fallback, args);
        }
      };
    },
  });
}

/** Adds `tipSlot()` to a provider: the slot of the latest block, as that provider reports it. */
function withTip<P extends IFetcher>(
  provider: P,
  tip: () => Promise<number>,
): P & { tipSlot(): Promise<number> } {
  return new Proxy(provider, {
    get(target, property) {
      if (property === "tipSlot") return tip;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  }) as P & { tipSlot(): Promise<number> };
}

/**
 * The provider for a network. Constructing it contacts nothing.
 *
 * Preprod: Koios, or Blockfrost with Koios as the fallback for reads when a project ID is given.
 * The tip is read from the same sources, in the same order. Devnet: Yaci DevKit.
 */
export function createChainProvider(
  network: "preprod" | "devnet",
  settings: ChainProviderSettings = {},
): FullChainProvider {
  if (network === "devnet") {
    const yaci = new YaciProvider(
      settings.yaciStoreUrl ?? "http://localhost:8080/api/v1/",
      settings.yaciAdminUrl ?? "http://localhost:10000",
    );
    return withTip(yaci, () => tipSlot(latestBlockTip(yaci)));
  }
  // Mesh sends an Authorization header only when a token is given.
  const koios = new KoiosProvider("preprod", settings.koiosToken as string);
  const koiosTipSlot = () => tipSlot(koiosTip(koios));
  if (!settings.blockfrostProjectId) return withTip(koios, koiosTipSlot);

  const blockfrost = new BlockfrostProvider(settings.blockfrostProjectId);
  const timeoutMs = settings.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return withTip(
    withReadFallback(blockfrost, koios, { timeoutMs }),
    tipWithFallback(() => tipSlot(blockfrost), koiosTipSlot, timeoutMs),
  );
}

/** The tip from the first source, or from the second when the first is down or busy. */
export function tipWithFallback(
  first: () => Promise<number>,
  second: () => Promise<number>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): () => Promise<number> {
  return async () => {
    try {
      return await withTimeout(first(), timeoutMs);
    } catch (error) {
      if (!isOutage(error)) throw error;
      return second();
    }
  };
}
