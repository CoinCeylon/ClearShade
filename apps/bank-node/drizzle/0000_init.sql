CREATE TYPE "public"."claim_status" AS ENUM('pending', 'registered', 'released', 'expired');--> statement-breakpoint
CREATE TYPE "public"."collateral_method" AS ENUM('claim_only', 'claim_and_pledge');--> statement-breakpoint
CREATE TYPE "public"."inbox_status" AS ENUM('received', 'in_progress', 'done', 'declined');--> statement-breakpoint
CREATE TYPE "public"."loan_status" AS ENUM('awaiting_approval', 'approved', 'active', 'repaid', 'enforced', 'declined', 'refused');--> statement-breakpoint
CREATE TYPE "public"."officer_role" AS ENUM('officer', 'approver');--> statement-breakpoint
CREATE TYPE "public"."one_time_key_use" AS ENUM('pledge', 'enforce_holder');--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"subject" text,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_id" text
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"loan_id" uuid NOT NULL,
	"key" "bytea" NOT NULL,
	"claim_secret" "bytea" NOT NULL,
	"nonce" "bytea",
	"claim_commitment" "bytea",
	"registered_at" bigint,
	"expires_at" bigint NOT NULL,
	"cap_at" bigint,
	"status" "claim_status" DEFAULT 'pending' NOT NULL,
	"midnight_tx_id" text,
	"last_renewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "claims_key_unique" UNIQUE("key")
);
--> statement-breakpoint
CREATE TABLE "event_cursor" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"cursor" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "event_cursor_one_row" CHECK ("event_cursor"."id")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" text NOT NULL,
	"title_id" text,
	"instrument" text NOT NULL,
	"bl_number" text NOT NULL,
	"bl_salt" "bytea",
	"report" jsonb,
	"report_hash" "bytea",
	"report_signature" "bytea",
	"holder_key_hash" text,
	"status" "inbox_status" DEFAULT 'received' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_request_id_unique" UNIQUE("request_id")
);
--> statement-breakpoint
CREATE TABLE "loans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"financing_request_id" text,
	"collateral_method" "collateral_method" NOT NULL,
	"title_id" text,
	"client_ref" text NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	"currency" text NOT NULL,
	"tenor_days" integer NOT NULL,
	"terms" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enforceable_after" bigint,
	"outstanding" numeric(20, 2) NOT NULL,
	"status" "loan_status" DEFAULT 'awaiting_approval' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loans_financing_request_id_unique" UNIQUE("financing_request_id"),
	CONSTRAINT "loans_currency_iso" CHECK ("loans"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "loans_tenor_positive" CHECK ("loans"."tenor_days" > 0),
	CONSTRAINT "loans_amount_positive" CHECK ("loans"."amount" > 0 and "loans"."outstanding" >= 0),
	CONSTRAINT "loans_enforceable_after_with_pledge" CHECK (("loans"."collateral_method" = 'claim_and_pledge') or ("loans"."enforceable_after" is null))
);
--> statement-breakpoint
CREATE TABLE "officer_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"officer_id" uuid NOT NULL,
	"token_hash" "bytea" NOT NULL,
	"csrf_token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "officer_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "officers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" "officer_role" DEFAULT 'officer' NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "officers_password_hash_argon2id" CHECK ("officers"."password_hash" like '$argon2id$%')
);
--> statement-breakpoint
CREATE TABLE "one_time_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_index" integer NOT NULL,
	"derivation_path" text NOT NULL,
	"key_hash" text NOT NULL,
	"used_for" "one_time_key_use" NOT NULL,
	"loan_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "one_time_keys_account_index_unique" UNIQUE("account_index"),
	CONSTRAINT "one_time_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "saga_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"saga_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"from_state" text,
	"to_state" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sagas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"financing_request_id" text,
	"loan_id" uuid,
	"step" integer DEFAULT 1 NOT NULL,
	"state" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp with time zone,
	"version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sagas_financing_request_id_unique" UNIQUE("financing_request_id"),
	CONSTRAINT "sagas_step_range" CHECK ("sagas"."step" between 1 and 11)
);
--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "officer_sessions" ADD CONSTRAINT "officer_sessions_officer_id_officers_id_fk" FOREIGN KEY ("officer_id") REFERENCES "public"."officers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "one_time_keys" ADD CONSTRAINT "one_time_keys_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saga_events" ADD CONSTRAINT "saga_events_saga_id_sagas_id_fk" FOREIGN KEY ("saga_id") REFERENCES "public"."sagas"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sagas" ADD CONSTRAINT "sagas_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_at" ON "audit_log" USING btree ("at");--> statement-breakpoint
CREATE INDEX "claims_loan_id" ON "claims" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "officer_sessions_officer_id" ON "officer_sessions" USING btree ("officer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "officers_email_lower" ON "officers" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "saga_events_saga_id" ON "saga_events" USING btree ("saga_id","id");