CREATE TABLE "webhook_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"url" text NOT NULL,
	"event_types" text[] DEFAULT '{}'::text[] NOT NULL,
	"secret_ciphertext" "bytea" NOT NULL,
	"secret_wrapped_key" "bytea" NOT NULL,
	"previous_ciphertext" "bytea",
	"previous_wrapped_key" "bytea",
	"previous_until" timestamp with time zone,
	"active" boolean DEFAULT true NOT NULL,
	"disabled_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_endpoints_url_length" CHECK (char_length("webhook_endpoints"."url") BETWEEN 8 AND 500)
);
--> statement-breakpoint
CREATE TABLE "webhook_outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" bigint NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_status" integer,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "webhook_outbox_status_known" CHECK ("webhook_outbox"."status" IN ('pending', 'delivered', 'dead')),
	CONSTRAINT "webhook_outbox_attempts_range" CHECK ("webhook_outbox"."attempts" BETWEEN 0 AND 10),
	CONSTRAINT "webhook_outbox_last_error_length" CHECK (char_length("webhook_outbox"."last_error") BETWEEN 1 AND 40)
);
--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_outbox" ADD CONSTRAINT "webhook_outbox_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_outbox" ADD CONSTRAINT "webhook_outbox_endpoint_id_webhook_endpoints_id_fk" FOREIGN KEY ("endpoint_id") REFERENCES "public"."webhook_endpoints"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "webhook_endpoints_organisation_id_idx" ON "webhook_endpoints" USING btree ("organisation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_outbox_event_endpoint_key" ON "webhook_outbox" USING btree ("event_id","endpoint_id");--> statement-breakpoint
CREATE INDEX "webhook_outbox_due_idx" ON "webhook_outbox" USING btree ("status","next_attempt_at");
--> statement-breakpoint
-- The app writes deliveries in the same transaction as the event, and marks them sent or dead.
GRANT SELECT, INSERT, UPDATE, DELETE ON "webhook_endpoints" TO clearshade_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "webhook_outbox" TO clearshade_app;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE webhook_outbox_id_seq TO clearshade_app;
--> statement-breakpoint
-- The check worker writes events through the same feed, so it can queue a delivery. It cannot read a secret.
GRANT SELECT (id, organisation_id, event_types, active) ON "webhook_endpoints" TO clearshade_worker;
--> statement-breakpoint
GRANT INSERT ON "webhook_outbox" TO clearshade_worker;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE webhook_outbox_id_seq TO clearshade_worker;