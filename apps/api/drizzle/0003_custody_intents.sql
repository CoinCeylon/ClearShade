CREATE TYPE "public"."custody_intent_action" AS ENUM('issue', 'transfer', 'request_surrender', 'approve_surrender', 'list', 'cancel_listing', 'confirm_release', 'pledge');--> statement-breakpoint
CREATE TYPE "public"."custody_intent_status" AS ENUM('approved', 'consumed', 'expired', 'revoked');--> statement-breakpoint
CREATE TABLE "custody_intents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"action" "custody_intent_action" NOT NULL,
	"organisation_id" uuid NOT NULL,
	"custody_key_id" uuid NOT NULL,
	"title_id" text,
	"approved_by_user_id" uuid,
	"financing_request_id" uuid,
	"requesting_bank_org_id" uuid,
	"expected" jsonb NOT NULL,
	"status" "custody_intent_status" DEFAULT 'approved' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custody_intents_title_id_format" CHECK ("custody_intents"."title_id" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "custody_intents_consumed_tx_hash_format" CHECK ("custody_intents"."consumed_tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "custody_intents_consumed_has_hash" CHECK (("custody_intents"."status" = 'consumed') = ("custody_intents"."consumed_tx_hash" IS NOT NULL)),
	CONSTRAINT "custody_intents_one_authority" CHECK ((
        "custody_intents"."action" <> 'pledge'
        AND "custody_intents"."approved_by_user_id" IS NOT NULL
        AND "custody_intents"."financing_request_id" IS NULL AND "custody_intents"."requesting_bank_org_id" IS NULL
      ) OR (
        "custody_intents"."action" = 'pledge'
        AND "custody_intents"."approved_by_user_id" IS NULL
        AND "custody_intents"."financing_request_id" IS NOT NULL AND "custody_intents"."requesting_bank_org_id" IS NOT NULL
      ))
);
--> statement-breakpoint
ALTER TABLE "custody_intents" ADD CONSTRAINT "custody_intents_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_intents" ADD CONSTRAINT "custody_intents_custody_key_id_custody_keys_id_fk" FOREIGN KEY ("custody_key_id") REFERENCES "public"."custody_keys"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_intents" ADD CONSTRAINT "custody_intents_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_intents" ADD CONSTRAINT "custody_intents_financing_request_id_financing_requests_id_fk" FOREIGN KEY ("financing_request_id") REFERENCES "public"."financing_requests"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_intents" ADD CONSTRAINT "custody_intents_requesting_bank_org_id_organisations_id_fk" FOREIGN KEY ("requesting_bank_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "custody_intents_status_expires_at_idx" ON "custody_intents" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "custody_intents_title_id_idx" ON "custody_intents" USING btree ("title_id");--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "custody_intents" TO clearshade_app;
