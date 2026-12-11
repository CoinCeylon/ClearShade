CREATE TABLE "surrender_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title_id" text NOT NULL,
	"requested_by_org" uuid NOT NULL,
	"requested_by_user" uuid NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"approved_by_user" uuid,
	"approved_at" timestamp with time zone,
	"transaction_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "surrender_requests_status_known" CHECK ("surrender_requests"."status" IN ('requested', 'approved', 'withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "signers" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "sponsor_inputs" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "valid_from_slot" bigint;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "history" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "surrender_requests" ADD CONSTRAINT "surrender_requests_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surrender_requests" ADD CONSTRAINT "surrender_requests_requested_by_org_organisations_id_fk" FOREIGN KEY ("requested_by_org") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surrender_requests" ADD CONSTRAINT "surrender_requests_requested_by_user_users_id_fk" FOREIGN KEY ("requested_by_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surrender_requests" ADD CONSTRAINT "surrender_requests_approved_by_user_users_id_fk" FOREIGN KEY ("approved_by_user") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "surrender_requests" ADD CONSTRAINT "surrender_requests_transaction_id_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."transactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "surrender_requests_title_id_idx" ON "surrender_requests" USING btree ("title_id");--> statement-breakpoint
CREATE UNIQUE INDEX "surrender_requests_one_open_per_title" ON "surrender_requests" USING btree ("title_id") WHERE "surrender_requests"."status" = 'requested';--> statement-breakpoint
-- The runtime role reads and writes surrender requests, as it does the other tables: data only.
GRANT SELECT, INSERT, UPDATE, DELETE ON "surrender_requests" TO clearshade_app;
