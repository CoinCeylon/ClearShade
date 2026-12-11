CREATE TYPE "public"."ai_check_outcome" AS ENUM('pass', 'fail', 'needs_review');--> statement-breakpoint
CREATE TYPE "public"."api_key_role" AS ENUM('bank_node', 'carrier');--> statement-breakpoint
CREATE TYPE "public"."audit_actor_type" AS ENUM('user', 'api_key', 'system', 'custody');--> statement-breakpoint
CREATE TYPE "public"."audit_outcome" AS ENUM('success', 'denied', 'error');--> statement-breakpoint
CREATE TYPE "public"."custody_key_purpose" AS ENUM('carrier_member', 'holder');--> statement-breakpoint
CREATE TYPE "public"."document_type" AS ENUM('invoice', 'packing_list', 'bill_of_lading', 'lc_terms');--> statement-breakpoint
CREATE TYPE "public"."financing_request_status" AS ENUM('open', 'accepted', 'declined', 'withdrawn', 'pledged', 'closed');--> statement-breakpoint
CREATE TYPE "public"."idempotency_state" AS ENUM('in_progress', 'completed');--> statement-breakpoint
CREATE TYPE "public"."listing_mode" AS ENUM('atomic_swap', 'bank_confirmed');--> statement-breakpoint
CREATE TYPE "public"."membership_role" AS ENUM('carrier', 'exporter', 'importer', 'admin');--> statement-breakpoint
CREATE TYPE "public"."organisation_kind" AS ENUM('carrier', 'exporter', 'importer', 'bank', 'consortium');--> statement-breakpoint
CREATE TYPE "public"."title_event_kind" AS ENUM('issued', 'transferred', 'pledged', 'pledge_released', 'enforced', 'listed', 'listing_cancelled', 'sold', 'released', 'surrendered');--> statement-breakpoint
CREATE TYPE "public"."title_status" AS ENUM('issuing', 'active', 'pledged', 'listed', 'surrendered');--> statement-breakpoint
CREATE TYPE "public"."transaction_status" AS ENUM('built', 'signed', 'submitted', 'confirmed', 'expired', 'failed');--> statement-breakpoint
CREATE TABLE "ai_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"requested_by" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"outcome" "ai_check_outcome",
	"report_json" jsonb,
	"report_canonical" text,
	"report_hash" text,
	"signature" text,
	"signer_public_key" text,
	"ruleset_version" text,
	"model_id" text,
	"error" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_checks_report_hash_format" CHECK ("ai_checks"."report_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ai_checks_signature_format" CHECK ("ai_checks"."signature" ~ '^[0-9a-f]{128}$'),
	CONSTRAINT "ai_checks_signer_public_key_format" CHECK ("ai_checks"."signer_public_key" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"role" "api_key_role" NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_key_hash_format" CHECK ("api_keys"."key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_keys_prefix_length" CHECK (char_length("api_keys"."prefix") = 12)
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" "audit_actor_type" NOT NULL,
	"actor_id" text,
	"organisation_id" uuid,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"request_id" text,
	"ip" "inet",
	"outcome" "audit_outcome" NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "custody_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"purpose" "custody_key_purpose" NOT NULL,
	"key_hash" text NOT NULL,
	"public_key" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"iv" "bytea" NOT NULL,
	"auth_tag" "bytea" NOT NULL,
	"wrapped_dek" "bytea" NOT NULL,
	"dek_iv" "bytea" NOT NULL,
	"dek_auth_tag" "bytea" NOT NULL,
	"master_key_version" integer NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custody_keys_key_hash_format" CHECK ("custody_keys"."key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "custody_keys_public_key_format" CHECK ("custody_keys"."public_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "custody_keys_master_key_version_positive" CHECK ("custody_keys"."master_key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"organisation_id" uuid NOT NULL,
	"type" "document_type" NOT NULL,
	"filename" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"storage_key" text NOT NULL,
	"encryption" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_sha256_format" CHECK ("documents"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "documents_size_bytes_positive" CHECK ("documents"."size_bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "financing_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"exporter_org_id" uuid NOT NULL,
	"bank_org_id" uuid NOT NULL,
	"check_id" uuid NOT NULL,
	"status" "financing_request_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"principal" text NOT NULL,
	"key" text NOT NULL,
	"method" text NOT NULL,
	"route" text NOT NULL,
	"request_hash" text NOT NULL,
	"state" "idempotency_state" DEFAULT 'in_progress' NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY("principal","key"),
	CONSTRAINT "idempotency_keys_request_hash_format" CHECK ("idempotency_keys"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "idempotency_keys_completed_has_response" CHECK ("idempotency_keys"."state" = 'in_progress' OR "idempotency_keys"."response_status" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"mode" "listing_mode" NOT NULL,
	"buyer_key_hash" text NOT NULL,
	"expires_at" bigint NOT NULL,
	"price" bigint,
	"lender_amount" bigint,
	"buyer_bank_key_hash" text,
	"terms_hash" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listings_buyer_key_hash_format" CHECK ("listings"."buyer_key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "listings_buyer_bank_key_hash_format" CHECK ("listings"."buyer_bank_key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "listings_terms_hash_format" CHECK ("listings"."terms_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "listings_expires_at_not_negative" CHECK ("listings"."expires_at" >= 0),
	CONSTRAINT "listings_terms_match_mode" CHECK ((
        "listings"."mode" = 'atomic_swap'
        AND "listings"."price" IS NOT NULL AND "listings"."price" >= 1
        AND "listings"."lender_amount" IS NOT NULL AND "listings"."lender_amount" >= 0 AND "listings"."lender_amount" <= "listings"."price"
        AND "listings"."buyer_bank_key_hash" IS NULL AND "listings"."terms_hash" IS NULL
      ) OR (
        "listings"."mode" = 'bank_confirmed'
        AND "listings"."price" IS NULL AND "listings"."lender_amount" IS NULL
        AND "listings"."buyer_bank_key_hash" IS NOT NULL AND "listings"."terms_hash" IS NOT NULL
      ))
);
--> statement-breakpoint
CREATE TABLE "memberships" (
	"user_id" uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"role" "membership_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_pkey" PRIMARY KEY("user_id","organisation_id")
);
--> statement-breakpoint
CREATE TABLE "organisations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"kind" "organisation_kind" NOT NULL,
	"carrier_code" text,
	"country" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisations_slug_format" CHECK ("organisations"."slug" ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
	CONSTRAINT "organisations_carrier_code_format" CHECK ("organisations"."carrier_code" ~ '^[A-Z0-9]{2,10}$'),
	CONSTRAINT "organisations_carrier_code_only_for_carriers" CHECK ("organisations"."carrier_code" IS NULL OR "organisations"."kind" = 'carrier'),
	CONSTRAINT "organisations_country_format" CHECK ("organisations"."country" ~ '^[A-Z]{2}$')
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"organisation_id" uuid NOT NULL,
	"role" "membership_role" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone,
	"ip" "inet",
	"user_agent" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_format" CHECK ("sessions"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "title_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"kind" "title_event_kind" NOT NULL,
	"tx_hash" text NOT NULL,
	"block_hash" text,
	"slot" bigint,
	"block_time" timestamp with time zone,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "title_events_tx_hash_format" CHECK ("title_events"."tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "title_events_block_hash_format" CHECK ("title_events"."block_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "titles" (
	"title_id" text PRIMARY KEY NOT NULL,
	"carrier_org_id" uuid NOT NULL,
	"carrier_key_hash" text NOT NULL,
	"holder_key_hash" text NOT NULL,
	"status" "title_status" DEFAULT 'issuing' NOT NULL,
	"utxo_tx_hash" text,
	"utxo_index" integer,
	"last_tx_hash" text,
	"block_hash" text,
	"slot" bigint,
	"bl_number" text NOT NULL,
	"carrier_code" text NOT NULL,
	"bl_number_normalised" text NOT NULL,
	"bl_details" jsonb NOT NULL,
	"bl_salt" text NOT NULL,
	"doc_salt" text NOT NULL,
	"doc_sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "titles_title_id_format" CHECK ("titles"."title_id" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_carrier_key_hash_format" CHECK ("titles"."carrier_key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "titles_holder_key_hash_format" CHECK ("titles"."holder_key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "titles_utxo_tx_hash_format" CHECK ("titles"."utxo_tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_utxo_index_not_negative" CHECK ("titles"."utxo_index" >= 0),
	CONSTRAINT "titles_last_tx_hash_format" CHECK ("titles"."last_tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_block_hash_format" CHECK ("titles"."block_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_bl_salt_format" CHECK ("titles"."bl_salt" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_doc_salt_format" CHECK ("titles"."doc_salt" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "titles_doc_sha256_format" CHECK ("titles"."doc_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" text NOT NULL,
	"title_id" text,
	"cbor_unsigned" text NOT NULL,
	"body_hash" text NOT NULL,
	"required_signers" text[] DEFAULT '{}'::text[] NOT NULL,
	"witnesses" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "transaction_status" DEFAULT 'built' NOT NULL,
	"tx_hash" text,
	"valid_to_slot" bigint,
	"submitted_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"block_hash" text,
	"error" text,
	"created_by_org" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "transactions_cbor_unsigned_format" CHECK ("transactions"."cbor_unsigned" ~ '^([0-9a-f]{2})+$'),
	CONSTRAINT "transactions_body_hash_format" CHECK ("transactions"."body_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transactions_tx_hash_format" CHECK ("transactions"."tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "transactions_block_hash_format" CHECK ("transactions"."block_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"last_sign_in_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_lower_case" CHECK ("users"."email" = lower("users"."email")),
	CONSTRAINT "users_password_hash_argon2id" CHECK ("users"."password_hash" LIKE '$argon2id$%')
);
--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_keys" ADD CONSTRAINT "custody_keys_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_exporter_org_id_organisations_id_fk" FOREIGN KEY ("exporter_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_bank_org_id_organisations_id_fk" FOREIGN KEY ("bank_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_check_id_ai_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."ai_checks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "title_events" ADD CONSTRAINT "title_events_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "titles" ADD CONSTRAINT "titles_carrier_org_id_organisations_id_fk" FOREIGN KEY ("carrier_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_created_by_org_organisations_id_fk" FOREIGN KEY ("created_by_org") REFERENCES "public"."organisations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_checks_title_id_idx" ON "ai_checks" USING btree ("title_id");--> statement-breakpoint
CREATE INDEX "ai_checks_status_idx" ON "ai_checks" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "api_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_organisation_id_name_key" ON "api_keys" USING btree ("organisation_id","name");--> statement-breakpoint
CREATE INDEX "audit_log_at_idx" ON "audit_log" USING btree ("at");--> statement-breakpoint
CREATE INDEX "audit_log_organisation_id_at_idx" ON "audit_log" USING btree ("organisation_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "custody_keys_key_hash_key" ON "custody_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "custody_keys_organisation_id_idx" ON "custody_keys" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_storage_key_key" ON "documents" USING btree ("storage_key");--> statement-breakpoint
CREATE INDEX "documents_title_id_idx" ON "documents" USING btree ("title_id");--> statement-breakpoint
CREATE INDEX "financing_requests_bank_org_id_status_idx" ON "financing_requests" USING btree ("bank_org_id","status");--> statement-breakpoint
CREATE INDEX "financing_requests_title_id_idx" ON "financing_requests" USING btree ("title_id");--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "listings_title_id_idx" ON "listings" USING btree ("title_id");--> statement-breakpoint
CREATE INDEX "listings_status_idx" ON "listings" USING btree ("status");--> statement-breakpoint
CREATE INDEX "memberships_organisation_id_idx" ON "memberships" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organisations_slug_key" ON "organisations" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "organisations_carrier_code_key" ON "organisations" USING btree ("carrier_code");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_at_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "title_events_title_id_tx_hash_kind_key" ON "title_events" USING btree ("title_id","tx_hash","kind");--> statement-breakpoint
CREATE INDEX "title_events_title_id_slot_idx" ON "title_events" USING btree ("title_id","slot");--> statement-breakpoint
CREATE UNIQUE INDEX "titles_carrier_code_bl_number_normalised_key" ON "titles" USING btree ("carrier_code","bl_number_normalised");--> statement-breakpoint
CREATE INDEX "titles_holder_key_hash_idx" ON "titles" USING btree ("holder_key_hash");--> statement-breakpoint
CREATE INDEX "titles_status_idx" ON "titles" USING btree ("status");--> statement-breakpoint
CREATE INDEX "titles_carrier_org_id_idx" ON "titles" USING btree ("carrier_org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "transactions_body_hash_key" ON "transactions" USING btree ("body_hash");--> statement-breakpoint
CREATE INDEX "transactions_status_idx" ON "transactions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "transactions_title_id_idx" ON "transactions" USING btree ("title_id");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_key" ON "users" USING btree ("email");