/*
 * The platform database (DESIGN §8.6). Drizzle tables and enums; the SQL migrations in ../../drizzle
 * are generated from this file with `pnpm --filter @clearshade/api db:generate` and committed.
 *
 * What this database must never hold (DESIGN §4.3): a loan amount, tenor, rate or client. Those live
 * in each bank's own node. `financing_requests` has no amount column, and `listings` can hold the
 * amounts of an atomic swap only, which are public on Cardano anyway; a constraint keeps them empty
 * for a bank-confirmed sale, whose terms exist here as a hash and nothing else.
 *
 * Conventions:
 *   - uuid primary keys made by the database, except where a natural key exists (a title's ID);
 *   - every time is `timestamptz`; a time that mirrors an on-chain field is POSIX milliseconds (bigint);
 *   - hashes and key hashes are lower-case hex text, each with a CHECK on its length and alphabet;
 *   - ciphertext is `bytea`;
 *   - secrets are never stored: an API key and a session token as their SHA-256, a password as argon2id.
 *
 * DESIGN §8.6 also names `surrender_requests`. It is not here yet: it comes with the issue that
 * defines its columns (#32), in a migration of its own. A migration that adds a table must state
 * the grants of the runtime role, as 0001_audit_log_append_only.sql does.
 */
import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  inet,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

/** Raw bytes (`bytea`): ciphertext, IVs, authentication tags. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => timestamptz("created_at").notNull().defaultNow();
const updatedAt = () => timestamptz("updated_at").notNull().defaultNow();

/** `column` is exactly `bytes` bytes of lower-case hex. A null passes, as in any CHECK. */
const isHex = (column: AnyPgColumn, bytes: number): SQL =>
  sql`${column} ~ ${sql.raw(`'^[0-9a-f]{${bytes * 2}}$'`)}`;

const HASH_BYTES = 32; // SHA-256, blake2b-256, transaction and block hashes
const KEY_HASH_BYTES = 28; // blake2b-224 of a verification key

export const organisationKind = pgEnum("organisation_kind", [
  "carrier",
  "exporter",
  "importer",
  "bank",
  "consortium",
]);
/** What a person may do for an organisation. Bank officers are not here: they sign in to their bank's node. */
export const membershipRole = pgEnum("membership_role", ["carrier", "exporter", "importer", "admin"]);
export const apiKeyRole = pgEnum("api_key_role", ["bank_node", "carrier"]);
export const custodyKeyPurpose = pgEnum("custody_key_purpose", ["carrier_member", "holder"]);
/**
 * `invalid_datum` (#33): the title's token is on chain in an output the indexer cannot read (a datum
 * that does not decode, or the token outside the title script). Nothing about it is guessed.
 */
export const titleStatus = pgEnum("title_status", [
  "issuing",
  "active",
  "pledged",
  "listed",
  "surrendered",
  "invalid_datum",
]);
export const titleEventKind = pgEnum("title_event_kind", [
  "issued",
  "transferred",
  "pledged",
  "pledge_released",
  "enforced",
  "listed",
  "listing_cancelled",
  "sold",
  "released",
  "surrendered",
]);
export const documentType = pgEnum("document_type", [
  "invoice",
  "packing_list",
  "bill_of_lading",
  "lc_terms",
]);
/** Decided by the rules, never by the model (DESIGN §10.1). */
export const aiCheckOutcome = pgEnum("ai_check_outcome", ["pass", "fail", "needs_review"]);
export const financingRequestStatus = pgEnum("financing_request_status", [
  "open",
  "accepted",
  "declined",
  "withdrawn",
  "pledged",
  "closed",
]);
export const listingMode = pgEnum("listing_mode", ["atomic_swap", "bank_confirmed"]);
export const transactionStatus = pgEnum("transaction_status", [
  "built",
  "signed",
  "submitted",
  "confirmed",
  "expired",
  "failed",
]);
export const idempotencyState = pgEnum("idempotency_state", ["in_progress", "completed"]);
export const auditActorType = pgEnum("audit_actor_type", ["user", "api_key", "system", "custody"]);
export const auditOutcome = pgEnum("audit_outcome", ["success", "denied", "error"]);

export const organisations = pgTable(
  "organisations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    kind: organisationKind("kind").notNull(),
    /** The carrier's code in the on-chain registry and in every bill it issues. Carriers only. */
    carrierCode: text("carrier_code"),
    /** ISO 3166-1 alpha-2. */
    country: text("country"),
    /**
     * A member bank's key in the Cardano registry (#43): the key its node signs a Mode A release
     * with. Public on Cardano. Banks only, and one bank per key. It says which key is the bank's;
     * whether the key is a bank in the registry now is read from the registry, never from here.
     */
    registryKeyHash: text("registry_key_hash"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("organisations_slug_key").on(table.slug),
    uniqueIndex("organisations_registry_key_hash_key").on(table.registryKeyHash),
    check("organisations_registry_key_hash_format", isHex(table.registryKeyHash, KEY_HASH_BYTES)),
    check(
      "organisations_registry_key_only_for_banks",
      sql`${table.registryKeyHash} IS NULL OR ${table.kind} = 'bank'`,
    ),
    uniqueIndex("organisations_carrier_code_key").on(table.carrierCode),
    check("organisations_slug_format", sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}$'`),
    check("organisations_carrier_code_format", sql`${table.carrierCode} ~ '^[A-Z0-9]{2,10}$'`),
    check(
      "organisations_carrier_code_only_for_carriers",
      sql`${table.carrierCode} IS NULL OR ${table.kind} = 'carrier'`,
    ),
    check("organisations_country_format", sql`${table.country} ~ '^[A-Z]{2}$'`),
  ],
);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Stored lower-case, so that one address is one user. */
    email: text("email").notNull(),
    /** argon2id, in its own encoded form. Never the password. */
    passwordHash: text("password_hash").notNull(),
    displayName: text("display_name").notNull(),
    disabledAt: timestamptz("disabled_at"),
    lastSignInAt: timestamptz("last_sign_in_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("users_email_key").on(table.email),
    check("users_email_lower_case", sql`${table.email} = lower(${table.email})`),
    check("users_password_hash_argon2id", sql`${table.passwordHash} LIKE '$argon2id$%'`),
  ],
);

export const memberships = pgTable(
  "memberships",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    role: membershipRole("role").notNull(),
    /** May manage the organisation's own API keys (DESIGN §8.3, "org admin"). */
    isOrgAdmin: boolean("is_org_admin").notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ name: "memberships_pkey", columns: [table.userId, table.organisationId] }),
    index("memberships_organisation_id_idx").on(table.organisationId),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The first 12 characters of the key, to tell keys apart on screen. Not enough to use one. */
    prefix: text("prefix").notNull(),
    /** SHA-256 of the key. The key itself is shown once, when it is made, and never stored. */
    keyHash: text("key_hash").notNull(),
    role: apiKeyRole("role").notNull(),
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lastUsedAt: timestamptz("last_used_at"),
    expiresAt: timestamptz("expires_at"),
    revokedAt: timestamptz("revoked_at"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("api_keys_key_hash_key").on(table.keyHash),
    uniqueIndex("api_keys_organisation_id_name_key").on(table.organisationId, table.name),
    check("api_keys_key_hash_format", isHex(table.keyHash, HASH_BYTES)),
    check("api_keys_prefix_length", sql`char_length(${table.prefix}) = 12`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** SHA-256 of the cookie value. The value itself is never stored. */
    tokenHash: text("token_hash").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    role: membershipRole("role").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    lastSeenAt: timestamptz("last_seen_at"),
    ip: inet("ip"),
    userAgent: text("user_agent"),
    revokedAt: timestamptz("revoked_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("sessions_token_hash_key").on(table.tokenHash),
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
    check("sessions_token_hash_format", isHex(table.tokenHash, HASH_BYTES)),
  ],
);

/** Signing keys held for carriers and exporters (demo custody, DESIGN §8.4). Rows are written only by #16. */
export const custodyKeys = pgTable(
  "custody_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    purpose: custodyKeyPurpose("purpose").notNull(),
    /** blake2b-224 of the public key: what the chain knows this key by. */
    keyHash: text("key_hash").notNull(),
    publicKey: text("public_key").notNull(),
    /** The private key, AES-256-GCM under a data key of its own. */
    ciphertext: bytea("ciphertext").notNull(),
    iv: bytea("iv").notNull(),
    authTag: bytea("auth_tag").notNull(),
    /** That data key, wrapped by the master key from the environment. */
    wrappedDek: bytea("wrapped_dek").notNull(),
    dekIv: bytea("dek_iv").notNull(),
    dekAuthTag: bytea("dek_auth_tag").notNull(),
    masterKeyVersion: integer("master_key_version").notNull(),
    disabledAt: timestamptz("disabled_at"),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("custody_keys_key_hash_key").on(table.keyHash),
    index("custody_keys_organisation_id_idx").on(table.organisationId),
    check("custody_keys_key_hash_format", isHex(table.keyHash, KEY_HASH_BYTES)),
    check("custody_keys_public_key_format", isHex(table.publicKey, 32)),
    check("custody_keys_master_key_version_positive", sql`${table.masterKeyVersion} >= 1`),
  ],
);

export const titles = pgTable(
  "titles",
  {
    /** The title token's asset name: blake2b-256 of the seed out-ref (DESIGN §5.4). */
    titleId: text("title_id").primaryKey(),
    carrierOrgId: uuid("carrier_org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    carrierKeyHash: text("carrier_key_hash").notNull(),
    holderKeyHash: text("holder_key_hash").notNull(),
    status: titleStatus("status").notNull().default("issuing"),
    /** Where the title is on Cardano now. Empty until the mint is seen. */
    utxoTxHash: text("utxo_tx_hash"),
    utxoIndex: integer("utxo_index"),
    lastTxHash: text("last_tx_hash"),
    /** The block of the latest transaction. If that block is rolled back, the title is read again. */
    blockHash: text("block_hash"),
    slot: bigint("slot", { mode: "bigint" }),
    /** The height of that block: how far the latest transaction is from the tip (#33). */
    blockHeight: bigint("block_height", { mode: "bigint" }),
    /** The title's datum as the indexer last decoded it from the chain. Public: anyone can read it there. */
    datum: jsonb("datum"),
    blNumber: text("bl_number").notNull(),
    carrierCode: text("carrier_code").notNull(),
    blNumberNormalised: text("bl_number_normalised").notNull(),
    /** Vessel, voyage, ports, parties, containers. */
    blDetails: jsonb("bl_details").notNull(),
    /** Sensitive: shared only with a bank the exporter approaches. Never sent to the public or the carrier. */
    blSalt: text("bl_salt").notNull(),
    docSalt: text("doc_salt").notNull(),
    docSha256: text("doc_sha256").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    // One title for one bill: what the member B/L lookup searches.
    uniqueIndex("titles_carrier_code_bl_number_normalised_key").on(
      table.carrierCode,
      table.blNumberNormalised,
    ),
    index("titles_holder_key_hash_idx").on(table.holderKeyHash),
    index("titles_status_idx").on(table.status),
    index("titles_carrier_org_id_idx").on(table.carrierOrgId),
    check("titles_title_id_format", isHex(table.titleId, HASH_BYTES)),
    check("titles_carrier_key_hash_format", isHex(table.carrierKeyHash, KEY_HASH_BYTES)),
    check("titles_holder_key_hash_format", isHex(table.holderKeyHash, KEY_HASH_BYTES)),
    check("titles_utxo_tx_hash_format", isHex(table.utxoTxHash, HASH_BYTES)),
    check("titles_utxo_index_not_negative", sql`${table.utxoIndex} >= 0`),
    check("titles_last_tx_hash_format", isHex(table.lastTxHash, HASH_BYTES)),
    check("titles_block_hash_format", isHex(table.blockHash, HASH_BYTES)),
    check("titles_bl_salt_format", isHex(table.blSalt, HASH_BYTES)),
    check("titles_doc_salt_format", isHex(table.docSalt, HASH_BYTES)),
    check("titles_doc_sha256_format", isHex(table.docSha256, HASH_BYTES)),
  ],
);

export const titleEvents = pgTable(
  "title_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    titleId: text("title_id")
      .notNull()
      .references(() => titles.titleId, { onDelete: "cascade" }),
    kind: titleEventKind("kind").notNull(),
    txHash: text("tx_hash").notNull(),
    blockHash: text("block_hash"),
    slot: bigint("slot", { mode: "bigint" }),
    /** The block's height and the transaction's place in the block: the chain's own order (#33). */
    blockHeight: bigint("block_height", { mode: "bigint" }),
    txIndex: integer("tx_index"),
    blockTime: timestamptz("block_time"),
    /** Public fields only: what anyone can read on Cardano. */
    data: jsonb("data")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (table) => [
    // The indexer may see a transaction twice; it must not record it twice.
    uniqueIndex("title_events_title_id_tx_hash_kind_key").on(table.titleId, table.txHash, table.kind),
    index("title_events_title_id_slot_idx").on(table.titleId, table.slot),
    check("title_events_tx_hash_format", isHex(table.txHash, HASH_BYTES)),
    check("title_events_block_hash_format", isHex(table.blockHash, HASH_BYTES)),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    titleId: text("title_id")
      .notNull()
      .references(() => titles.titleId, { onDelete: "cascade" }),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    type: documentType("type").notNull(),
    filename: text("filename").notNull(),
    sha256: text("sha256").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** Where the encrypted file is in the document store. The content is never in this database. */
    storageKey: text("storage_key").notNull(),
    /** Algorithm, IV, authentication tag and key version. Never a key. */
    encryption: jsonb("encryption").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex("documents_storage_key_key").on(table.storageKey),
    index("documents_title_id_idx").on(table.titleId),
    check("documents_sha256_format", isHex(table.sha256, HASH_BYTES)),
    check("documents_size_bytes_positive", sql`${table.sizeBytes} > 0`),
  ],
);

/** Where a check is (#41, #42). `completed` means it has a signed report; nothing else does. */
export const AI_CHECK_STATUSES = [
  "queued",
  "extracting",
  "extracted",
  "needs_review",
  "failed",
  "completed",
] as const;

/**
 * One AI document check (DESIGN §10). Two parties write here, and the grants of
 * 0005_ai_check_storage.sql keep them apart:
 *   - the API (`clearshade_app`) makes a check: title, who asked, `queued`. It cannot write an
 *     extraction or any part of a report;
 *   - the check worker (`clearshade_worker`) reads the documents, stores the extraction and the
 *     signed report.
 * A row that is `completed` holds a signed report and is never changed again: a trigger refuses the
 * UPDATE for every role. A re-run is a new row.
 */
export const aiChecks = pgTable(
  "ai_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    titleId: text("title_id")
      .notNull()
      .references(() => titles.titleId, { onDelete: "cascade" }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** The exporter organisation the check was started for: the title's holder at that moment. */
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    /** One of `AI_CHECK_STATUSES`. A new check is `queued`. */
    status: text("status").notNull().default("queued"),
    /**
     * What was read from the documents, after grounding (`CheckExtraction` of @clearshade/shared).
     * It quotes the documents. Not covered by the signature.
     */
    extraction: jsonb("extraction"),
    outcome: aiCheckOutcome("outcome"),
    /** The report, to query. */
    reportJson: jsonb("report_json"),
    /**
     * The report as canonical JSON text (RFC 8785): the exact bytes that were hashed and signed.
     * `jsonb` does not keep key order or number spelling, so the signed text is kept beside it.
     */
    reportCanonical: text("report_canonical"),
    /** blake2b-256 of `report_canonical`: what the signature covers, and the pledge's `report_hash`. */
    reportHash: text("report_hash"),
    /** Ed25519, 64 bytes as hex. */
    signature: text("signature"),
    signerPublicKey: text("signer_public_key"),
    rulesetVersion: text("ruleset_version"),
    modelId: text("model_id"),
    /** Not written by the check worker: an error's message can quote a document. See `error_type`. */
    error: text("error"),
    /** Why a check failed: a short code such as `document-hash-mismatch`. Never a message. */
    errorType: text("error_type"),
    completedAt: timestamptz("completed_at"),
    createdAt: createdAt(),
  },
  (table) => [
    index("ai_checks_title_id_idx").on(table.titleId),
    index("ai_checks_status_idx").on(table.status),
    check("ai_checks_report_hash_format", isHex(table.reportHash, HASH_BYTES)),
    check("ai_checks_signature_format", isHex(table.signature, 64)),
    check("ai_checks_signer_public_key_format", isHex(table.signerPublicKey, 32)),
    check(
      "ai_checks_status_known",
      sql`${table.status} IN (${sql.raw(AI_CHECK_STATUSES.map((status) => `'${status}'`).join(", "))})`,
    ),
    check("ai_checks_error_type_format", sql`${table.errorType} ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$'`),
    // A check is completed exactly when it has a report, and a report is whole or absent.
    check(
      "ai_checks_completed_has_report",
      sql`(${table.status} = 'completed') = (${table.reportCanonical} IS NOT NULL)`,
    ),
    check(
      "ai_checks_report_is_whole",
      sql`(
        ${table.reportCanonical} IS NULL AND ${table.reportJson} IS NULL AND ${table.reportHash} IS NULL
        AND ${table.signature} IS NULL AND ${table.signerPublicKey} IS NULL AND ${table.outcome} IS NULL
        AND ${table.rulesetVersion} IS NULL AND ${table.modelId} IS NULL AND ${table.completedAt} IS NULL
      ) OR (
        ${table.reportCanonical} IS NOT NULL AND ${table.reportJson} IS NOT NULL AND ${table.reportHash} IS NOT NULL
        AND ${table.signature} IS NOT NULL AND ${table.signerPublicKey} IS NOT NULL AND ${table.outcome} IS NOT NULL
        AND ${table.rulesetVersion} IS NOT NULL AND ${table.modelId} IS NOT NULL AND ${table.completedAt} IS NOT NULL
        AND ${table.extraction} IS NOT NULL
      )`,
    ),
  ],
);

/**
 * The documents a check was started on: the latest of each type at that moment, with the hash the
 * file had then. Written once by the API when the check is made; nobody may change or remove a row.
 */
export const aiCheckDocuments = pgTable(
  "ai_check_documents",
  {
    checkId: uuid("check_id")
      .notNull()
      .references(() => aiChecks.id, { onDelete: "cascade" }),
    documentId: uuid("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "restrict" }),
    type: documentType("type").notNull(),
    sha256: text("sha256").notNull(),
  },
  (table) => [
    // One document of each type in a check.
    primaryKey({ name: "ai_check_documents_pkey", columns: [table.checkId, table.type] }),
    index("ai_check_documents_document_id_idx").on(table.documentId),
    check("ai_check_documents_sha256_format", isHex(table.sha256, HASH_BYTES)),
  ],
);

/**
 * The model's answers, kept so that a check run again sends only a changed file to the model (#41).
 * Keyed by the file's hash, the document type, the prompt version and the model that was asked.
 *
 * An answer quotes its document, so it is kept as the documents are: `sealed` is the answer under
 * the document key (IV, tag, ciphertext), bound to its key columns. The API's role has no right on
 * this table at all.
 */
export const aiExtractionCache = pgTable(
  "ai_extraction_cache",
  {
    sha256: text("sha256").notNull(),
    docType: documentType("doc_type").notNull(),
    promptVersion: text("prompt_version").notNull(),
    model: text("model").notNull(),
    sealed: bytea("sealed").notNull(),
    keyVersion: integer("key_version").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({
      name: "ai_extraction_cache_pkey",
      columns: [table.sha256, table.docType, table.promptVersion, table.model],
    }),
    check("ai_extraction_cache_sha256_format", isHex(table.sha256, HASH_BYTES)),
    check("ai_extraction_cache_key_version_positive", sql`${table.keyVersion} >= 1`),
  ],
);

/**
 * Painted pages (#60): for a file's hash, a page and the version of the analysis, which runs of text
 * a reader can see. Whoever can write a row here can make hidden text count as visible, so:
 *   - only the check worker's role may write, and the API's role has no right on the table at all;
 *   - `sealed` is the page under the document key, bound to its key columns: a row written by
 *     someone without that key does not open, and the page is painted again.
 */
export const aiPageCache = pgTable(
  "ai_page_cache",
  {
    sha256: text("sha256").notNull(),
    /** 1-based. */
    page: integer("page").notNull(),
    version: text("version").notNull(),
    sealed: bytea("sealed").notNull(),
    keyVersion: integer("key_version").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ name: "ai_page_cache_pkey", columns: [table.sha256, table.page, table.version] }),
    check("ai_page_cache_sha256_format", isHex(table.sha256, HASH_BYTES)),
    check("ai_page_cache_page_positive", sql`${table.page} >= 1`),
    check("ai_page_cache_key_version_positive", sql`${table.keyVersion} >= 1`),
  ],
);

/** Against a title, which the bank may pledge; or against the invoice of a shipment, with no title (#43). */
export const FINANCING_INSTRUMENTS = ["title", "invoice"] as const;
/** Why a bank declined, as a code and never in words (`FinancingDeclineReason` of @clearshade/shared). */
export const FINANCING_DECLINE_REASONS = ["already_financed", "verification_failed", "declined"] as const;

/**
 * An exporter asking one bank for finance. NO amount, tenor, rate or client column, now or later:
 * the loan's terms exist only in that bank's node (DESIGN §4.3). A test reads the column names.
 *
 * Two forms (#43). `title`: a title the exporter holds and its completed check. `invoice`: an
 * uploaded invoice and the bill it belongs to, with no title and no check. A constraint keeps each
 * row to one form. The bill number of an invoice request is here because the exporter chose to
 * tell this bank; like a title's bill number, it goes to that bank and to nobody else.
 */
export const financingRequests = pgTable(
  "financing_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    instrument: text("instrument").notNull().default("title"),
    titleId: text("title_id").references(() => titles.titleId, { onDelete: "cascade" }),
    exporterOrgId: uuid("exporter_org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    bankOrgId: uuid("bank_org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    checkId: uuid("check_id").references(() => aiChecks.id, { onDelete: "restrict" }),
    /** The invoice form: the uploaded invoice, the carrier's code and the bill number as given. */
    invoiceDocumentId: uuid("invoice_document_id").references(() => documents.id, { onDelete: "restrict" }),
    carrierCode: text("carrier_code"),
    blNumber: text("bl_number"),
    status: financingRequestStatus("status").notNull().default("open"),
    /** Set when the bank declines. A code: the platform is never told why in words. */
    declineReason: text("decline_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("financing_requests_bank_org_id_status_idx").on(table.bankOrgId, table.status),
    index("financing_requests_title_id_idx").on(table.titleId),
    index("financing_requests_exporter_org_id_idx").on(table.exporterOrgId),
    check("financing_requests_instrument_known", sql`${table.instrument} IN ('title', 'invoice')`),
    check(
      "financing_requests_one_form",
      sql`(
        ${table.instrument} = 'title' AND ${table.titleId} IS NOT NULL AND ${table.checkId} IS NOT NULL
        AND ${table.invoiceDocumentId} IS NULL AND ${table.carrierCode} IS NULL AND ${table.blNumber} IS NULL
      ) OR (
        ${table.instrument} = 'invoice' AND ${table.titleId} IS NULL AND ${table.checkId} IS NULL
        AND ${table.invoiceDocumentId} IS NOT NULL AND ${table.carrierCode} IS NOT NULL AND ${table.blNumber} IS NOT NULL
      )`,
    ),
    check("financing_requests_carrier_code_format", sql`${table.carrierCode} ~ '^[A-Z0-9]{2,10}$'`),
    check("financing_requests_bl_number_length", sql`char_length(${table.blNumber}) BETWEEN 1 AND 64`),
    check(
      "financing_requests_decline_reason_known",
      sql`${table.declineReason} IN ('already_financed', 'verification_failed', 'declined')`,
    ),
    // A reason only on a request that is declined.
    check(
      "financing_requests_reason_only_when_declined",
      sql`${table.declineReason} IS NULL OR ${table.status} = 'declined'`,
    ),
  ],
);

/**
 * Sale terms, exactly as they are on Cardano (DESIGN §5.4 SaleTerms).
 *
 * atomic_swap (Mode B): `price` and `lender_amount` in tUSD-D base units. They are public on chain.
 * bank_confirmed (Mode A): only `terms_hash` and the buyer's bank. The amounts are never stored:
 * the constraint below refuses a bank-confirmed row that carries one.
 */
export const listings = pgTable(
  "listings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    titleId: text("title_id")
      .notNull()
      .references(() => titles.titleId, { onDelete: "cascade" }),
    mode: listingMode("mode").notNull(),
    buyerKeyHash: text("buyer_key_hash").notNull(),
    /** POSIX milliseconds, as in the on-chain terms. */
    expiresAt: bigint("expires_at", { mode: "bigint" }).notNull(),
    price: bigint("price", { mode: "bigint" }),
    lenderAmount: bigint("lender_amount", { mode: "bigint" }),
    buyerBankKeyHash: text("buyer_bank_key_hash"),
    termsHash: text("terms_hash"),
    /**
     * `awaiting_lender` (proposed for a pledged title, nothing built), `listed` (its List
     * transaction was built) or `withdrawn` (closed before anything was built). Whether it is
     * open, sold or cancelled on Cardano is read from the title's history, not kept here.
     */
    status: text("status").notNull(),
    /** Who is selling, and the person who proposed it: the holder's approval of the List. (#43) */
    sellerOrgId: uuid("seller_org_id").references(() => organisations.id, { onDelete: "restrict" }),
    createdByUser: uuid("created_by_user").references(() => users.id, { onDelete: "restrict" }),
    /** The buyer's organisation, when the buyer was named as one. */
    buyerOrgId: uuid("buyer_org_id").references(() => organisations.id, { onDelete: "restrict" }),
    buyerBankOrgId: uuid("buyer_bank_org_id").references(() => organisations.id, { onDelete: "restrict" }),
    /**
     * The bank whose pledge the title carried when it was listed: the one asked to approve. Never
     * shown to the buyer, in an answer, an event or an error.
     */
    lenderOrgId: uuid("lender_org_id").references(() => organisations.id, { onDelete: "restrict" }),
    /** Whether the title was pledged when it was listed. */
    pledged: boolean("pledged").notNull().default(false),
    /**
     * Mode A terms of a title that is NOT pledged (price, currency, remittance account) and the
     * salt of their hash: the operator sees these, as DESIGN §7.2 states. For a pledged title they
     * are never sent to the platform, and the constraint below keeps the column empty.
     */
    modeATerms: jsonb("mode_a_terms"),
    termsSalt: text("terms_salt"),
    fundsConfirmedAt: timestamptz("funds_confirmed_at"),
    /** The seller's member who said the money had arrived: the approval custody signs the release against. */
    fundsConfirmedByUser: uuid("funds_confirmed_by_user").references(() => users.id, {
      onDelete: "restrict",
    }),
    /** The hash of the bank's payment reference the release under way names. Never its preimage. */
    releasePaymentRef: text("release_payment_ref"),
    /** The List, the Buy, the CancelListing and the ConfirmRelease built for this listing. */
    transactionId: uuid("transaction_id").references((): AnyPgColumn => transactions.id, {
      onDelete: "set null",
    }),
    buyTransactionId: uuid("buy_transaction_id").references((): AnyPgColumn => transactions.id, {
      onDelete: "set null",
    }),
    cancelTransactionId: uuid("cancel_transaction_id").references((): AnyPgColumn => transactions.id, {
      onDelete: "set null",
    }),
    releaseTransactionId: uuid("release_transaction_id").references((): AnyPgColumn => transactions.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("listings_title_id_idx").on(table.titleId),
    index("listings_buyer_key_hash_idx").on(table.buyerKeyHash),
    check("listings_terms_salt_format", isHex(table.termsSalt, HASH_BYTES)),
    // No Mode A terms of a pledged title, ever: they exist only in the two banks' nodes.
    check(
      "listings_mode_a_terms_unpledged_only",
      sql`${table.modeATerms} IS NULL OR (${table.mode} = 'bank_confirmed' AND ${table.pledged} = false)`,
    ),
    index("listings_status_idx").on(table.status),
    check("listings_buyer_key_hash_format", isHex(table.buyerKeyHash, KEY_HASH_BYTES)),
    check("listings_buyer_bank_key_hash_format", isHex(table.buyerBankKeyHash, KEY_HASH_BYTES)),
    check("listings_terms_hash_format", isHex(table.termsHash, HASH_BYTES)),
    check("listings_expires_at_not_negative", sql`${table.expiresAt} >= 0`),
    check(
      "listings_terms_match_mode",
      sql`(
        ${table.mode} = 'atomic_swap'
        AND ${table.price} IS NOT NULL AND ${table.price} >= 1
        AND (
          (${table.lenderAmount} IS NOT NULL AND ${table.lenderAmount} >= 0 AND ${table.lenderAmount} <= ${table.price})
          OR (${table.lenderAmount} IS NULL AND ${table.status} IN ('awaiting_lender', 'withdrawn'))
        )
        AND ${table.buyerBankKeyHash} IS NULL AND ${table.termsHash} IS NULL
      ) OR (
        ${table.mode} = 'bank_confirmed'
        AND ${table.price} IS NULL AND ${table.lenderAmount} IS NULL
        AND ${table.buyerBankKeyHash} IS NOT NULL
        AND (${table.termsHash} IS NOT NULL OR ${table.status} IN ('awaiting_lender', 'withdrawn'))
      )`,
    ),
  ],
);

export const transactions = pgTable(
  "transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** What the transaction does (issue, pledge, list and so on). Its vocabulary belongs to the transaction service (#32). */
    purpose: text("purpose").notNull(),
    titleId: text("title_id").references(() => titles.titleId, { onDelete: "set null" }),
    cborUnsigned: text("cbor_unsigned").notNull(),
    /** blake2b-256 of the transaction body: what every signer signs, and the transaction's ID. */
    bodyHash: text("body_hash").notNull(),
    /** Key hashes that must sign before the transaction can be submitted. */
    requiredSigners: text("required_signers")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Witnesses collected so far, by key hash. */
    witnesses: jsonb("witnesses")
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: transactionStatus("status").notNull().default("built"),
    txHash: text("tx_hash"),
    validToSlot: bigint("valid_to_slot", { mode: "bigint" }),
    submittedAt: timestamptz("submitted_at"),
    confirmedAt: timestamptz("confirmed_at"),
    blockHash: text("block_hash"),
    error: text("error"),
    createdByOrg: uuid("created_by_org").references(() => organisations.id, { onDelete: "set null" }),
    /**
     * Who signs, and how (#32): `[{ keyHash, role, source, intentId? }]`. `source` is `custody` (the
     * platform holds the key and signs for an approved intent), `external` (the witness is sent to
     * the witness endpoint) or `sponsor` (the fee sponsor, which signs last).
     */
    signers: jsonb("signers")
      .notNull()
      .default(sql`'[]'::jsonb`),
    /** The fee sponsor's outputs this transaction spends or puts up as collateral: `<tx hash>#<index>`. Reserved while the row is not final. */
    sponsorInputs: text("sponsor_inputs")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** `invalid_before`, when the transaction has one. */
    validFromSlot: bigint("valid_from_slot", { mode: "bigint" }),
    /** Every change of status, in order: `[{ from, to, event, at }]`. */
    history: jsonb("history")
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("transactions_body_hash_key").on(table.bodyHash),
    index("transactions_status_idx").on(table.status),
    index("transactions_title_id_idx").on(table.titleId),
    check("transactions_cbor_unsigned_format", sql`${table.cborUnsigned} ~ '^([0-9a-f]{2})+$'`),
    check("transactions_body_hash_format", isHex(table.bodyHash, HASH_BYTES)),
    check("transactions_tx_hash_format", isHex(table.txHash, HASH_BYTES)),
    check("transactions_block_hash_format", isHex(table.blockHash, HASH_BYTES)),
  ],
);

/** One row per (caller, Idempotency-Key): the answer to give if the same request comes again within 24 hours. */
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    /** Who sent it: a user's or an API key's ID. A key means something only to its sender. */
    principal: text("principal").notNull(),
    key: text("key").notNull(),
    method: text("method").notNull(),
    route: text("route").notNull(),
    /** SHA-256 of the request, to refuse the same key with a different request. */
    requestHash: text("request_hash").notNull(),
    state: idempotencyState("state").notNull().default("in_progress"),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body"),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ name: "idempotency_keys_pkey", columns: [table.principal, table.key] }),
    index("idempotency_keys_expires_at_idx").on(table.expiresAt),
    check("idempotency_keys_request_hash_format", isHex(table.requestHash, HASH_BYTES)),
    check(
      "idempotency_keys_completed_has_response",
      sql`${table.state} = 'in_progress' OR ${table.responseStatus} IS NOT NULL`,
    ),
  ],
);

/**
 * Who did what, when, and how it ended. Append-only: a trigger refuses UPDATE, DELETE and TRUNCATE
 * for every role, the owner included (0001_audit_log_append_only.sql). It has no foreign keys, so
 * that nothing else in the database ever needs to change or remove a row here.
 *
 * `details` holds names and IDs, never a secret, a bill number or an amount.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    at: timestamptz("at").notNull().defaultNow(),
    actorType: auditActorType("actor_type").notNull(),
    actorId: text("actor_id"),
    organisationId: uuid("organisation_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    requestId: text("request_id"),
    ip: inet("ip"),
    outcome: auditOutcome("outcome").notNull(),
    details: jsonb("details")
      .notNull()
      .default(sql`'{}'::jsonb`),
  },
  (table) => [
    index("audit_log_at_idx").on(table.at),
    index("audit_log_organisation_id_at_idx").on(table.organisationId, table.at),
  ],
);

export const custodyIntentAction = pgEnum("custody_intent_action", [
  "issue",
  "transfer",
  "request_surrender",
  "approve_surrender",
  "list",
  "cancel_listing",
  "confirm_release",
  "pledge",
]);
export const custodyIntentStatus = pgEnum("custody_intent_status", [
  "approved",
  "consumed",
  "expired",
  "revoked",
]);

/**
 * What a custody key has agreed to sign (DESIGN §8.4): one row per approved action. `expected` is
 * the transaction the action allows, worked out from the approved request and the chain, never
 * from a transaction someone built. An intent is used once and expires.
 *
 * An intent has exactly one authority: the user who approved it in the portal, or, for a pledge,
 * the open financing request and the bank whose node asked.
 */
export const custodyIntents = pgTable(
  "custody_intents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    action: custodyIntentAction("action").notNull(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    custodyKeyId: uuid("custody_key_id")
      .notNull()
      .references(() => custodyKeys.id, { onDelete: "restrict" }),
    /** The title's ID. For an issue it is the ID the new title will have. */
    titleId: text("title_id"),
    approvedByUserId: uuid("approved_by_user_id").references(() => users.id, { onDelete: "restrict" }),
    financingRequestId: uuid("financing_request_id").references(() => financingRequests.id, {
      onDelete: "restrict",
    }),
    requestingBankOrgId: uuid("requesting_bank_org_id").references(() => organisations.id, {
      onDelete: "restrict",
    }),
    expected: jsonb("expected").notNull(),
    status: custodyIntentStatus("status").notNull().default("approved"),
    expiresAt: timestamptz("expires_at").notNull(),
    /** The body hash of the one transaction this intent was used for. */
    consumedTxHash: text("consumed_tx_hash"),
    createdAt: createdAt(),
  },
  (table) => [
    index("custody_intents_status_expires_at_idx").on(table.status, table.expiresAt),
    index("custody_intents_title_id_idx").on(table.titleId),
    check("custody_intents_title_id_format", isHex(table.titleId, HASH_BYTES)),
    check("custody_intents_consumed_tx_hash_format", isHex(table.consumedTxHash, HASH_BYTES)),
    check(
      "custody_intents_consumed_has_hash",
      sql`(${table.status} = 'consumed') = (${table.consumedTxHash} IS NOT NULL)`,
    ),
    check(
      "custody_intents_one_authority",
      sql`(
        ${table.action} <> 'pledge'
        AND ${table.approvedByUserId} IS NOT NULL
        AND ${table.financingRequestId} IS NULL AND ${table.requestingBankOrgId} IS NULL
      ) OR (
        ${table.action} = 'pledge'
        AND ${table.approvedByUserId} IS NULL
        AND ${table.financingRequestId} IS NOT NULL AND ${table.requestingBankOrgId} IS NOT NULL
      )`,
    ),
  ],
);

/**
 * The event feed behind `GET /v1/events` (issue #33): one row per organisation an event is for.
 *
 * Rows are written only through `appendEvent` (src/events/append.ts), which takes a lock so that
 * IDs are committed in order: a reader that has seen row N never finds a smaller ID appear later.
 * The feed is append-only: the runtime role may INSERT and SELECT, nothing else (migration 0004).
 *
 * `data` carries IDs and public fields only. It never carries a salt, a bill number, an amount or
 * the name of a lending bank; `appendEvent` refuses a row that does. The one event that carries a
 * bill number and its salt, `financing_request.received`, can only be addressed to the bank the
 * exporter chose.
 */
export const events = pgTable(
  "events",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    /** The one organisation that may read this row. */
    audienceOrgId: uuid("audience_org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    /** `title.pledged`, `transaction.confirmed`, `check.completed` and so on. */
    type: text("type").notNull(),
    titleId: text("title_id").references(() => titles.titleId, { onDelete: "restrict" }),
    /** What the event is about besides the title: a transaction hash, a transaction ID, a request ID. */
    subjectId: text("subject_id"),
    data: jsonb("data")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (table) => [
    // The feed query: one organisation's rows after a cursor, in order.
    index("events_audience_org_id_id_idx").on(table.audienceOrgId, table.id),
    // "Was this already announced?": the indexer asks before it announces a transaction again.
    index("events_title_id_subject_id_idx").on(table.titleId, table.subjectId),
    check("events_type_format", sql`${table.type} ~ '^[a-z][a-z_]*(\\.[a-z][a-z_]*)+$'`),
    check("events_subject_id_length", sql`char_length(${table.subjectId}) BETWEEN 1 AND 128`),
    check("events_data_is_object", sql`jsonb_typeof(${table.data}) = 'object'`),
  ],
);

/**
 * The registry as the indexer last read it from Cardano (issue #33): one row per network.
 *
 * The registry UTxO is found by its auth NFT, never by its address alone. `datum` is the decoded
 * `RegistryDatum` (version, carriers with their codes, bank key hashes, admin key hashes,
 * threshold): all of it is public on chain. The block is kept so that a rollback is noticed.
 */
export const registryState = pgTable(
  "registry_state",
  {
    network: text("network").primaryKey(),
    /** The registry policy: the auth NFT is `<policy_id>.registry`. */
    policyId: text("policy_id").notNull(),
    /** The UTxO that holds the auth NFT now. */
    utxoTxHash: text("utxo_tx_hash").notNull(),
    utxoIndex: integer("utxo_index").notNull(),
    /** The decoded datum of that UTxO, or of the last one that decoded (see `undecodable_utxo`). */
    datum: jsonb("datum").notNull(),
    /** The datum's own `version`, which every update raises by one. */
    datumVersion: integer("datum_version").notNull(),
    /** The block of the transaction that made the UTxO. If that block is rolled back, the registry is read again. */
    blockHash: text("block_hash").notNull(),
    blockHeight: bigint("block_height", { mode: "bigint" }).notNull(),
    slot: bigint("slot", { mode: "bigint" }).notNull(),
    /**
     * Set when the UTxO that holds the NFT now has a datum that does not decode: `<tx hash>#<index>`.
     * The row then still describes the last UTxO that did decode. Nothing is guessed.
     */
    undecodableUtxo: text("undecodable_utxo"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    check("registry_state_network", sql`${table.network} IN ('preprod', 'devnet')`),
    check("registry_state_policy_id_format", isHex(table.policyId, KEY_HASH_BYTES)),
    check("registry_state_utxo_tx_hash_format", isHex(table.utxoTxHash, HASH_BYTES)),
    check("registry_state_utxo_index_not_negative", sql`${table.utxoIndex} >= 0`),
    check("registry_state_block_hash_format", isHex(table.blockHash, HASH_BYTES)),
    check("registry_state_datum_is_object", sql`jsonb_typeof(${table.datum}) = 'object'`),
    check(
      "registry_state_undecodable_utxo_format",
      sql`${table.undecodableUtxo} ~ '^[0-9a-f]{64}#[0-9]{1,5}$'`,
    ),
  ],
);

/**
 * A holder asking the carrier to take a title back (#32, step 11). The holder's call makes the
 * row; the carrier's approval builds the Surrender transaction and names it here.
 */
export const surrenderRequests = pgTable(
  "surrender_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    titleId: text("title_id")
      .notNull()
      .references(() => titles.titleId, { onDelete: "cascade" }),
    /** The holder's organisation, and the person who asked. */
    requestedByOrg: uuid("requested_by_org")
      .notNull()
      .references(() => organisations.id, { onDelete: "restrict" }),
    requestedByUser: uuid("requested_by_user")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** `requested`, then `approved` once the carrier has built the transaction, or `withdrawn`. */
    status: text("status").notNull().default("requested"),
    approvedByUser: uuid("approved_by_user").references(() => users.id, { onDelete: "restrict" }),
    approvedAt: timestamptz("approved_at"),
    /** The Surrender transaction the approval built. */
    transactionId: uuid("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index("surrender_requests_title_id_idx").on(table.titleId),
    check("surrender_requests_status_known", sql`${table.status} IN ('requested', 'approved', 'withdrawn')`),
    // One open request for a title at a time.
    uniqueIndex("surrender_requests_one_open_per_title")
      .on(table.titleId)
      .where(sql`${table.status} = 'requested'`),
  ],
);

/**
 * The wallet an organisation signs with by itself (#43, #47): an importer's own CIP-30 wallet. The
 * link is made by signing a line of text with the wallet's key; only the key's hash and the
 * address are kept, both public on Cardano. One wallet per organisation, and one organisation per key.
 */
export const organisationWallets = pgTable(
  "organisation_wallets",
  {
    organisationId: uuid("organisation_id")
      .primaryKey()
      .references(() => organisations.id, { onDelete: "cascade" }),
    keyHash: text("key_hash").notNull(),
    address: text("address").notNull(),
    linkedByUser: uuid("linked_by_user")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    linkedAt: timestamptz("linked_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("organisation_wallets_key_hash_key").on(table.keyHash),
    check("organisation_wallets_key_hash_format", isHex(table.keyHash, KEY_HASH_BYTES)),
    check(
      "organisation_wallets_address_format",
      sql`${table.address} ~ '^addr_test1[02-9ac-hj-np-z]{50,110}$'`,
    ),
  ],
);

/**
 * Where an organisation wants a copy of its own events pushed (issue #58). Optional: the feed
 * stays the way bank nodes read events. The secret is sealed; the table never holds it in the clear.
 */
export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organisationId: uuid("organisation_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    /** Empty means every event type. Otherwise only the named ones. */
    eventTypes: text("event_types")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    secretCiphertext: bytea("secret_ciphertext").notNull(),
    secretWrappedKey: bytea("secret_wrapped_key").notNull(),
    /** The previous secret, still used for signing until `previous_until`. */
    previousCiphertext: bytea("previous_ciphertext"),
    previousWrappedKey: bytea("previous_wrapped_key"),
    previousUntil: timestamptz("previous_until"),
    active: boolean("active").notNull().default(true),
    disabledReason: text("disabled_reason"),
    createdAt: createdAt(),
  },
  (table) => [
    index("webhook_endpoints_organisation_id_idx").on(table.organisationId),
    check("webhook_endpoints_url_length", sql`char_length(${table.url}) BETWEEN 8 AND 500`),
  ],
);

/** One delivery of one event to one endpoint. Written in the same transaction as the event. */
export const webhookOutbox = pgTable(
  "webhook_outbox",
  {
    id: bigserial("id", { mode: "bigint" }).primaryKey(),
    eventId: bigint("event_id", { mode: "bigint" })
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    endpointId: uuid("endpoint_id")
      .notNull()
      .references(() => webhookEndpoints.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    deliveredAt: timestamptz("delivered_at"),
  },
  (table) => [
    uniqueIndex("webhook_outbox_event_endpoint_key").on(table.eventId, table.endpointId),
    index("webhook_outbox_due_idx").on(table.status, table.nextAttemptAt),
    check("webhook_outbox_status_known", sql`${table.status} IN ('pending', 'delivered', 'dead')`),
    check("webhook_outbox_attempts_range", sql`${table.attempts} BETWEEN 0 AND 10`),
    check("webhook_outbox_last_error_length", sql`char_length(${table.lastError}) BETWEEN 1 AND 40`),
  ],
);
