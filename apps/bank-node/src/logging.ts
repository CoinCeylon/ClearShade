/*
 * What a bank node's logs must never hold (DESIGN §13, SECURITY.md, issue #30): seeds, private
 * keys, the member secret, the pepper, claim secrets, nonces, shipment keys, bill numbers and
 * their salts, loan amounts, client references and terms, API keys, session cookies, passwords.
 *
 * Three layers:
 *   1. The node does not log request or response bodies, headers or raw URLs at all. The request
 *      log holds the route pattern, status, duration and request ID only.
 *   2. Redaction by field name, below, for whatever a log call passes in by name. Pino wildcards
 *      match ONE level: keep sensitive fields at the top level of a logged object, or do not log it.
 *   3. A scrubber for the secrets this process holds (scrubber.ts): every log line passes through
 *      it before it is written, so a secret inside an error message or a stack is cut out too.
 */
import type { Scrubber } from "./scrubber.js";

export const REDACTED = "[redacted]";

/** Field names of secrets: redacted in logs, and refused outright in an audit row (audit.ts). */
export const SECRET_KEYS = [
  // credentials
  "password",
  "passwordHash",
  "password_hash",
  "token",
  "tokenHash",
  "token_hash",
  "sessionToken",
  "session_token",
  "csrfToken",
  "csrf_token",
  "apiKey",
  "api_key",
  "key",
  "secret",
  "authorization",
  "cookie",
  // key material
  "seed",
  "mnemonic",
  "privateKey",
  "private_key",
  "skey",
  "root",
  "oneTimeRoot",
  "one_time_root",
  // consortium and bank secrets
  "pepper",
  "memberSecret",
  "member_secret",
  "auditTag",
  "audit_tag",
  "claimSecret",
  "claim_secret",
  "shipmentKey",
  "shipment_key",
  "nonce",
] as const;

/** Field names that are redacted at the top level of a logged object and one level down. */
export const SENSITIVE_KEYS = [
  ...SECRET_KEYS,
  // bill of lading and documents
  "blNumber",
  "bl_number",
  "blSalt",
  "bl_salt",
  "report",
  // loan data: held here, never logged
  "amount",
  "outstanding",
  "clientRef",
  "client_ref",
  "terms",
] as const;

const HEADER_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-csrf-token"]',
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  'headers["x-csrf-token"]',
  'headers["set-cookie"]',
];

export const REDACT_PATHS: string[] = [
  ...HEADER_PATHS,
  ...SENSITIVE_KEYS.flatMap((name) => [name, `*.${name}`]),
];

export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Where log lines go. Tests pass a stream to read them; the server leaves it out (stdout). */
export type LogStream = { write(line: string): void };

/** The logger options for Fastify (pino): JSON lines, redacted by name, scrubbed by value. */
export function loggerOptions(level: LogLevel, scrubber: Scrubber, stream?: LogStream) {
  const out: LogStream = stream ?? { write: (line) => void process.stdout.write(line) };
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    stream: { write: (line: string) => out.write(scrubber.scrub(line)) },
  };
}
