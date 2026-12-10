/*
 * The bank's own database (#30, step 2; DESIGN §4.3 and §9). Everything here stays in the bank:
 * loan amounts, clients, terms, the collateral method, claim secrets, nonces, one-time key
 * paths, saga state and the audit log. None of it is ever sent to the platform.
 *
 * `drizzle/` holds the migrations: 0000 is generated from this file (`pnpm db:generate`), 0001
 * adds what Drizzle cannot express (the append-only audit log, the checks on secret lengths).
 * A test compares this file with a migrated database.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => Uint8Array.from(value),
});

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => at("created_at").notNull().defaultNow();

/** How a loan is secured (#65): the claim alone, or the claim and a pledge of the title. */
export const collateralMethod = pgEnum("collateral_method", ["claim_only", "claim_and_pledge"]);
export const loanStatus = pgEnum("loan_status", [
  "awaiting_approval",
  "approved",
  "active",
  "repaid",
  "enforced",
  "declined",
  "refused",
]);
export const claimStatus = pgEnum("claim_status", ["pending", "registered", "released", "expired"]);
export const oneTimeKeyUse = pgEnum("one_time_key_use", ["pledge", "enforce_holder"]);
export const officerRole = pgEnum("officer_role", ["officer", "approver"]);
export const inboxStatus = pgEnum("inbox_status", ["received", "in_progress", "done", "declined"]);

export const loans = pgTable(
  "loans",
  {
    id: id(),
    /** The platform's financing request, when the case came through ClearShade. */
    financingRequestId: text("financing_request_id").unique(),
    collateralMethod: collateralMethod("collateral_method").notNull(),
    /** Absent for a claim-only loan on a shipment that has no title. */
    titleId: text("title_id"),
    clientRef: text("client_ref").notNull(),
    amount: numeric("amount", { precision: 20, scale: 2 }).notNull(),
    currency: text("currency").notNull(),
    tenorDays: integer("tenor_days").notNull(),
    terms: jsonb("terms").notNull().default({}),
    /** POSIX milliseconds. Set for a claim-and-pledge loan only. */
    enforceableAfter: bigint("enforceable_after", { mode: "bigint" }),
    outstanding: numeric("outstanding", { precision: 20, scale: 2 }).notNull(),
    status: loanStatus("status").notNull().default("awaiting_approval"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (table) => [
    check("loans_currency_iso", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("loans_tenor_positive", sql`${table.tenorDays} > 0`),
    check("loans_amount_positive", sql`${table.amount} > 0 and ${table.outstanding} >= 0`),
    // Only a pledge can be enforced, so only a pledged loan has the date.
    check(
      "loans_enforceable_after_with_pledge",
      sql`(${table.collateralMethod} = 'claim_and_pledge') or (${table.enforceableAfter} is null)`,
    ),
  ],
);

export const claims = pgTable(
  "claims",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => loans.id),
    /** The shipment key on Midnight. Never logged, never sent to the platform. */
    key: bytea("key").notNull().unique(),
    claimSecret: bytea("claim_secret").notNull(),
    /** With its commitment, only for a claim-and-pledge loan (#65). */
    nonce: bytea("nonce"),
    claimCommitment: bytea("claim_commitment"),
    /** Block time, in seconds, as the contract compares it. */
    registeredAt: bigint("registered_at", { mode: "bigint" }),
    expiresAt: bigint("expires_at", { mode: "bigint" }).notNull(),
    capAt: bigint("cap_at", { mode: "bigint" }),
    status: claimStatus("status").notNull().default("pending"),
    midnightTxId: text("midnight_tx_id"),
    lastRenewedAt: at("last_renewed_at"),
    createdAt: createdAt(),
  },
  (table) => [index("claims_loan_id").on(table.loanId)],
);

export const oneTimeKeys = pgTable("one_time_keys", {
  id: id(),
  accountIndex: integer("account_index").notNull().unique(),
  derivationPath: text("derivation_path").notNull(),
  /** The payment key hash, 28 bytes as hex. The private key is never stored anywhere. */
  keyHash: text("key_hash").notNull().unique(),
  usedFor: oneTimeKeyUse("used_for").notNull(),
  loanId: uuid("loan_id").references(() => loans.id),
  createdAt: createdAt(),
});

export const sagas = pgTable(
  "sagas",
  {
    id: id(),
    /** The idempotency key of a case from the platform; a repeat event finds the same saga. */
    financingRequestId: text("financing_request_id").unique(),
    loanId: uuid("loan_id").references(() => loans.id),
    step: integer("step").notNull().default(1),
    state: text("state").notNull(),
    /** Expected title out-ref, platform transaction ID, Cardano tx hash, validity upper bound. No secrets. */
    data: jsonb("data").notNull().default({}),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: at("next_attempt_at"),
    /** Optimistic lock: a write names the version it read. */
    version: integer("version").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (table) => [check("sagas_step_range", sql`${table.step} between 1 and 11`)],
);

export const sagaEvents = pgTable(
  "saga_events",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    sagaId: uuid("saga_id")
      .notNull()
      .references(() => sagas.id),
    step: integer("step").notNull(),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    detail: jsonb("detail").notNull().default({}),
    at: at("at").notNull().defaultNow(),
  },
  (table) => [index("saga_events_saga_id").on(table.sagaId, table.id)],
);

/** Financing requests from the platform's event feed. */
export const inbox = pgTable("inbox", {
  id: id(),
  requestId: text("request_id").notNull().unique(),
  titleId: text("title_id"),
  instrument: text("instrument").notNull(),
  /** Where the case came from: the platform's event feed, or the bank's own loan system (#65). */
  source: text("source").notNull().default("platform"),
  /** The carrier's registry code, when the case names it (a shipment with no title). */
  carrierCode: text("carrier_code"),
  blNumber: text("bl_number").notNull(),
  blSalt: bytea("bl_salt"),
  report: jsonb("report"),
  reportHash: bytea("report_hash"),
  reportSignature: bytea("report_signature"),
  holderKeyHash: text("holder_key_hash"),
  status: inboxStatus("status").notNull().default("received"),
  receivedAt: at("received_at").notNull().defaultNow(),
});

/** Where the node is in the platform's event feed. One row. */
export const eventCursor = pgTable(
  "event_cursor",
  {
    id: boolean("id").primaryKey().default(true),
    cursor: text("cursor"),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (table) => [check("event_cursor_one_row", sql`${table.id}`)],
);

export const officers = pgTable(
  "officers",
  {
    id: id(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    /** argon2id, in its own encoded form. */
    passwordHash: text("password_hash").notNull(),
    role: officerRole("role").notNull().default("officer"),
    disabledAt: at("disabled_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("officers_email_lower").on(sql`lower(${table.email})`),
    check("officers_password_hash_argon2id", sql`${table.passwordHash} like '$argon2id$%'`),
  ],
);

export const officerSessions = pgTable(
  "officer_sessions",
  {
    id: id(),
    officerId: uuid("officer_id")
      .notNull()
      .references(() => officers.id),
    /** HMAC-SHA-256 of the session token under SESSION_SECRET. The token itself is never stored. */
    tokenHash: bytea("token_hash").notNull().unique(),
    csrfToken: text("csrf_token").notNull(),
    createdAt: createdAt(),
    expiresAt: at("expires_at").notNull(),
    revokedAt: at("revoked_at"),
  },
  (table) => [index("officer_sessions_officer_id").on(table.officerId)],
);

/** Who did what, when. Append-only: migration 0001 makes the database refuse any change to a row. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    at: at("at").notNull().defaultNow(),
    /** An officer's ID, or "system". */
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    /** What the action was on: a loan ID, a key hash, a saga ID. */
    subject: text("subject"),
    /** Public facts only. audit.ts refuses a field named like a secret. */
    detail: jsonb("detail").notNull().default({}),
    requestId: text("request_id"),
  },
  (table) => [index("audit_log_at").on(table.at)],
);
