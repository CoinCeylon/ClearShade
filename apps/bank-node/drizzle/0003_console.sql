CREATE TABLE "chain_txs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"loan_id" uuid,
	"listing_id" uuid,
	"platform_tx_id" text NOT NULL,
	"tx_hash" text NOT NULL,
	"ttl_slot" bigint NOT NULL,
	"status" text NOT NULL,
	"confirmations" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chain_txs_hash" CHECK ("chain_txs"."tx_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"officer_id" text NOT NULL,
	"key" text NOT NULL,
	"route" text NOT NULL,
	"status" integer NOT NULL,
	"body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"platform_listing_id" text NOT NULL,
	"role" text NOT NULL,
	"loan_id" uuid,
	"title_id" text NOT NULL,
	"mode" text NOT NULL,
	"buyer" text NOT NULL,
	"buyer_bank" text,
	"expires_at" bigint NOT NULL,
	"price" bigint,
	"lender_amount" bigint,
	"terms" jsonb,
	"terms_salt" "bytea",
	"terms_hash" text,
	"payment_ref" text,
	"peer_id" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "listings_platform_listing_id_unique" UNIQUE("platform_listing_id"),
	CONSTRAINT "listings_role" CHECK ("listings"."role" in ('lender', 'importer_bank')),
	CONSTRAINT "listings_mode" CHECK ("listings"."mode" in ('atomic_swap', 'bank_confirmed')),
	CONSTRAINT "listings_loan_for_lender" CHECK (("listings"."role" = 'lender') = ("listings"."loan_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "inbox" ADD COLUMN "exporter" text;--> statement-breakpoint
ALTER TABLE "inbox" ADD COLUMN "diligence" jsonb;--> statement-breakpoint
ALTER TABLE "chain_txs" ADD CONSTRAINT "chain_txs_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_loan_id_loans_id_fk" FOREIGN KEY ("loan_id") REFERENCES "public"."loans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chain_txs_loan_id" ON "chain_txs" USING btree ("loan_id");--> statement-breakpoint
CREATE INDEX "chain_txs_listing_id" ON "chain_txs" USING btree ("listing_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_officer_key" ON "idempotency_keys" USING btree ("officer_id","key");