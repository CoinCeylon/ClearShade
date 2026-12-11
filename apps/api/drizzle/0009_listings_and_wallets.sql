CREATE TABLE "organisation_wallets" (
	"organisation_id" uuid PRIMARY KEY NOT NULL,
	"key_hash" text NOT NULL,
	"address" text NOT NULL,
	"linked_by_user" uuid NOT NULL,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organisation_wallets_key_hash_format" CHECK ("organisation_wallets"."key_hash" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "organisation_wallets_address_format" CHECK ("organisation_wallets"."address" ~ '^addr_test1[02-9ac-hj-np-z]{50,110}$')
);
--> statement-breakpoint
ALTER TABLE "listings" DROP CONSTRAINT "listings_terms_match_mode";--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "seller_org_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "created_by_user" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "buyer_org_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "buyer_bank_org_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "lender_org_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "pledged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "mode_a_terms" jsonb;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "terms_salt" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "funds_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "funds_confirmed_by_user" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "release_payment_ref" text;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "buy_transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "cancel_transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "listings" ADD COLUMN "release_transaction_id" uuid;--> statement-breakpoint
ALTER TABLE "organisation_wallets" ADD CONSTRAINT "organisation_wallets_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisation_wallets" ADD CONSTRAINT "organisation_wallets_linked_by_user_users_id_fk" FOREIGN KEY ("linked_by_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "organisation_wallets_key_hash_key" ON "organisation_wallets" USING btree ("key_hash");--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_seller_org_id_organisations_id_fk" FOREIGN KEY ("seller_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_created_by_user_users_id_fk" FOREIGN KEY ("created_by_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_buyer_org_id_organisations_id_fk" FOREIGN KEY ("buyer_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_buyer_bank_org_id_organisations_id_fk" FOREIGN KEY ("buyer_bank_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_lender_org_id_organisations_id_fk" FOREIGN KEY ("lender_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_funds_confirmed_by_user_users_id_fk" FOREIGN KEY ("funds_confirmed_by_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_buy_transaction_id_transactions_id_fk" FOREIGN KEY ("buy_transaction_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_cancel_transaction_id_transactions_id_fk" FOREIGN KEY ("cancel_transaction_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_release_transaction_id_transactions_id_fk" FOREIGN KEY ("release_transaction_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "listings_buyer_key_hash_idx" ON "listings" USING btree ("buyer_key_hash");--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_terms_salt_format" CHECK ("listings"."terms_salt" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_mode_a_terms_unpledged_only" CHECK ("listings"."mode_a_terms" IS NULL OR ("listings"."mode" = 'bank_confirmed' AND "listings"."pledged" = false));--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_terms_match_mode" CHECK ((
        "listings"."mode" = 'atomic_swap'
        AND "listings"."price" IS NOT NULL AND "listings"."price" >= 1
        AND (
          ("listings"."lender_amount" IS NOT NULL AND "listings"."lender_amount" >= 0 AND "listings"."lender_amount" <= "listings"."price")
          OR ("listings"."lender_amount" IS NULL AND "listings"."status" IN ('awaiting_lender', 'withdrawn'))
        )
        AND "listings"."buyer_bank_key_hash" IS NULL AND "listings"."terms_hash" IS NULL
      ) OR (
        "listings"."mode" = 'bank_confirmed'
        AND "listings"."price" IS NULL AND "listings"."lender_amount" IS NULL
        AND "listings"."buyer_bank_key_hash" IS NOT NULL
        AND ("listings"."terms_hash" IS NOT NULL OR "listings"."status" IN ('awaiting_lender', 'withdrawn'))
      ));--> statement-breakpoint
-- The runtime role reads and writes wallet links, as it does the other tables: data only.
GRANT SELECT, INSERT, UPDATE, DELETE ON "organisation_wallets" TO clearshade_app;
