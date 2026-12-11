/*
 * GET /healthz: the process is up. Touches nothing.
 * GET /readyz:  the four things the API depends on answer, each given 2 seconds, all at once.
 *
 * /readyz says which checks failed and nothing more: no URL, no key, no upstream error text. The
 * checks themselves come in through `deps` (readiness.ts has the real ones), so tests can fake them.
 *
 * Both routes are outside /v1, are to be left out of rate limits (#15), and log at `debug`, so a
 * probe every few seconds does not fill the log.
 */
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import { ProblemError, problemResponses } from "../errors.js";

export const READINESS_CHECKS = ["database", "koios", "proofServer", "midnightIndexer"] as const;
export type ReadinessCheckName = (typeof READINESS_CHECKS)[number];

/** Resolves if the dependency answers; rejects, or ignores `signal` and runs out of time, if not. */
export type ReadinessCheck = (signal: AbortSignal) => Promise<void>;
export type ReadinessChecks = Record<ReadinessCheckName, ReadinessCheck>;

export const READINESS_TIMEOUT_MS = 2000;

const Healthz = z.strictObject({ status: z.literal("ok") }).describe("The process is up.");
const Readyz = z
  .strictObject({
    status: z.literal("ready"),
    checks: z.strictObject({
      database: z.literal("ok"),
      koios: z.literal("ok"),
      proofServer: z.literal("ok"),
      midnightIndexer: z.literal("ok"),
    }),
  })
  .describe("Every dependency answered.");

type Passed = { name: ReadinessCheckName; ok: true };
type Failed = { name: ReadinessCheckName; ok: false; reason: string };

/** Runs one check with a time limit. Never rejects. */
export async function runCheck(
  name: ReadinessCheckName,
  check: ReadinessCheck,
  timeoutMs: number,
): Promise<Passed | Failed> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });
  try {
    await Promise.race([check(controller.signal), timedOut]);
    return { name, ok: true };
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
    return { name, ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}

export type HealthOptions = { checks: ReadinessChecks; timeoutMs?: number };

export function healthPlugin(
  instance: FastifyInstance,
  options: HealthOptions,
  done: (error?: Error) => void,
): void {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;

  app.get(
    "/healthz",
    {
      config: { requestLogLevel: "debug", rateLimit: false },
      schema: {
        tags: ["Health"],
        summary: "The process is up. Checks no dependency.",
        security: [],
        response: { 200: Healthz, ...problemResponses() },
      },
    },
    (_request, reply) => {
      void reply.header("cache-control", "no-store");
      return { status: "ok" as const };
    },
  );

  app.get(
    "/readyz",
    {
      config: { requestLogLevel: "debug", rateLimit: false },
      schema: {
        tags: ["Health"],
        summary:
          "The database, Koios, the proof server and the Midnight indexer answer. A 503 names the checks that failed in `errors`.",
        security: [],
        response: { 200: Readyz, ...problemResponses(503) },
      },
    },
    async (request, reply) => {
      const outcomes = await Promise.all(
        READINESS_CHECKS.map((name) => runCheck(name, options.checks[name], timeoutMs)),
      );
      const failed = outcomes.filter((outcome): outcome is Failed => !outcome.ok);
      if (failed.length > 0) {
        for (const outcome of failed)
          request.log.warn({ check: outcome.name, reason: outcome.reason }, "readiness check failed");
        throw new ProblemError("dependency-unavailable", {
          title: "The API is not ready",
          detail: `Failing checks: ${failed.map((outcome) => outcome.name).join(", ")}.`,
          errors: failed.map((outcome) => ({ path: outcome.name, message: "unavailable" })),
        });
      }
      void reply.header("cache-control", "no-store");
      return {
        status: "ready" as const,
        checks: {
          database: "ok" as const,
          koios: "ok" as const,
          proofServer: "ok" as const,
          midnightIndexer: "ok" as const,
        },
      };
    },
  );

  done();
}
