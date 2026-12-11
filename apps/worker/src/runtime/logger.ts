/*
 * The worker's logger: JSON lines, with errors written by the same serialiser as the API's
 * (`serialiseError` of @clearshade/shared), so a database error is logged by class, code,
 * constraint and table, and never with its message, its query or its parameters.
 */
import { serialiseError } from "@clearshade/shared";
import { pino } from "pino";

/** What the worker's code logs through. A test passes one that collects lines. */
export type Log = {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
};

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Field names that are never written, at the top level of a logged object and one level down. */
const REDACT = ["authorization", "token", "password", "secret", "connectionString", "databaseUrl"];

export function createLogger(level: LogLevel, stream?: { write(line: string): void }): Log {
  const options = {
    level,
    base: { service: "worker" },
    redact: { paths: [...REDACT, ...REDACT.map((name) => `*.${name}`)], censor: "[redacted]" },
    serializers: { err: serialiseError },
  };
  return stream === undefined ? pino(options) : pino(options, stream);
}
