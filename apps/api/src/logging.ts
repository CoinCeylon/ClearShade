/*
 * What the API's logs must never hold (DESIGN §13, SECURITY.md): bill numbers, salts, the pepper,
 * shipment keys, claim secrets, nonces, member secrets, loan amounts, payment references, API keys,
 * session cookies, passwords, private keys and document content.
 *
 * Two layers:
 *   1. The API does not log request or response bodies, headers or raw URLs at all. The request log
 *      (plugins/request-id.ts) holds the route pattern, status, duration and request ID only.
 *   2. Redaction, below, for whatever a later log call passes in by name.
 *
 * Pino wildcards match ONE level. `*.password` covers `{ body: { password } }` and, with the
 * top-level path, `{ password }`; it does not cover `{ a: { b: { password } } }`. Keep sensitive
 * fields at the top level of a logged object, or do not log the object.
 */

import { serialiseError } from "@clearshade/shared";

export const REDACTED = "[redacted]";

/** Field names that are redacted at the top level of a logged object and one level down. */
export const SENSITIVE_KEYS = [
  // credentials
  "password",
  "passwordHash",
  "password_hash",
  "token",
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
  "masterKey",
  "master_key",
  "dataKey",
  "data_key",
  "dek",
  // consortium and bank secrets
  "pepper",
  "memberSecret",
  "member_secret",
  "claimSecret",
  "claim_secret",
  "shipmentKey",
  "shipment_key",
  "nonce",
  // bill of lading and documents
  "blNumber",
  "bl_number",
  "blNumberNormalised",
  "bl_number_normalised",
  "blSalt",
  "bl_salt",
  "docSalt",
  "doc_salt",
  "content",
  "pdf",
  // loan data (held by bank nodes only, but never logged if it ever passes through)
  "amount",
  "loanAmount",
  "loan_amount",
  "paymentReference",
  "payment_reference",
] as const;

const HEADER_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-csrf-token"]',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  "headers.authorization",
  "headers.cookie",
  'headers["x-csrf-token"]',
  'headers["x-api-key"]',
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

/**
 * Fastify's types say an `err` serialiser returns a message and a stack, as pino's own does. Pino
 * writes whatever object it is given; for a database error ours has neither, on purpose.
 */
type PinoError = { type: string; message: string; stack: string };
const errorForLog = (error: unknown): PinoError => serialiseError(error) as PinoError;

/**
 * The logger options for Fastify (pino): JSON lines, redacted.
 *
 * `err` is written by `serialiseError` from @clearshade/shared, not by pino's own serialiser, which
 * copies an error's message and every field of it. A failed query's message holds the query and its
 * parameters, and PostgreSQL's error holds the offending row: an email, a password hash. A database
 * error is therefore logged by class, code, constraint and table only, and so is its chain of causes.
 */
export function loggerOptions(level: LogLevel, stream?: LogStream) {
  return {
    level,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    serializers: { err: errorForLog },
    ...(stream === undefined ? {} : { stream }),
  };
}
