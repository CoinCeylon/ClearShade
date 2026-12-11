ALTER TABLE "inbox" ADD COLUMN "source" text DEFAULT 'platform' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox" ADD COLUMN "carrier_code" text;