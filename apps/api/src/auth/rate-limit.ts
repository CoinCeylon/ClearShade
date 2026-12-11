/*
 * Rate limits (DESIGN §8.1, threat T16), with @fastify/rate-limit and its in-memory store.
 *
 *   every route        300 a minute per caller: per API key when a bearer token is sent (by a
 *                      hash of the token, so no database is asked), otherwise per address
 *   sign-in            20 a minute per address, and 5 a minute per address and email
 *   refused API keys   20 a minute per address; after that every key from that address waits
 *   uploads (later)    20 a minute per caller, set on the route with `config.rateLimit`
 *
 * Over a limit the answer is the `rate-limited` problem, 429, with `Retry-After` in seconds.
 * Health routes are exempt.
 *
 * The store is in this process's memory: it starts empty after a restart and is not shared between
 * instances. That is enough for one API instance; more than one needs a shared store.
 */
import { hex, sha256, utf8 } from "@clearshade/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { rateLimited } from "../errors.js";

export const MINUTE_MS = 60_000;

export const LIMITS = {
  global: 300,
  signInPerAddress: 20,
  signInPerEmail: 5,
  refusedKeysPerAddress: 20,
  uploadsPerCaller: 20,
  /** GET /v1/bl-lookup, for each API key: the lookup is an oracle (#43). */
  blLookupsPerKey: 30,
} as const;

/** The bucket a request is counted in for the global limit. */
export function globalBucket(request: FastifyRequest): string {
  const token = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
  // A hash, so the store never holds a key; 16 hex characters are enough to keep callers apart.
  return token === undefined ? `ip:${request.ip}` : `key:${hex(sha256(utf8(token))).slice(0, 16)}`;
}

/** What the plugin throws when a limit is passed: our problem, with the wait in seconds. */
export function limitExceeded(_request: FastifyRequest, context: { ttl: number }): Error {
  return rateLimited(Math.max(1, context.ttl / 1000));
}

export type Limiter = {
  /** Counts one more for this key and throws the 429 problem if that passes the limit. */
  count(request: FastifyRequest, key: string): Promise<void>;
  /** Throws the 429 problem if the limit is already reached, without counting. */
  check(request: FastifyRequest, key: string): Promise<void>;
};

const LIMITER_KEY = Symbol("limiter key");
type Keyed = FastifyRequest & { [LIMITER_KEY]?: string };

/** A limit that is counted by hand, where the key or the moment depends on more than the request line. */
export function createLimiter(app: FastifyInstance, name: string, max: number): Limiter {
  const limit = app.createRateLimit({
    max,
    timeWindow: MINUTE_MS,
    keyGenerator: (request) => `${name}:${(request as Keyed)[LIMITER_KEY] ?? ""}`,
  });
  const run = async (request: FastifyRequest, key: string, increment: boolean) => {
    (request as Keyed)[LIMITER_KEY] = key;
    const state = await limit(request, { increment });
    if (!state.isAllowed && state.isExceeded) throw rateLimited(Math.max(1, state.ttlInSeconds));
  };
  return {
    count: (request, key) => run(request, key, true),
    check: (request, key) => run(request, key, false),
  };
}
