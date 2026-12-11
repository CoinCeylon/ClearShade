ALTER TYPE "public"."title_status" ADD VALUE 'invalid_datum';--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"audience_org_id" uuid NOT NULL,
	"type" text NOT NULL,
	"title_id" text,
	"subject_id" text,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_type_format" CHECK ("events"."type" ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$'),
	CONSTRAINT "events_subject_id_length" CHECK (char_length("events"."subject_id") BETWEEN 1 AND 128),
	CONSTRAINT "events_data_is_object" CHECK (jsonb_typeof("events"."data") = 'object')
);
--> statement-breakpoint
CREATE TABLE "registry_state" (
	"network" text PRIMARY KEY NOT NULL,
	"policy_id" text NOT NULL,
	"utxo_tx_hash" text NOT NULL,
	"utxo_index" integer NOT NULL,
	"datum" jsonb NOT NULL,
	"datum_version" integer NOT NULL,
	"block_hash" text NOT NULL,
	"block_height" bigint NOT NULL,
	"slot" bigint NOT NULL,
	"undecodable_utxo" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "registry_state_network" CHECK ("registry_state"."network" IN ('preprod', 'devnet')),
	CONSTRAINT "registry_state_policy_id_format" CHECK ("registry_state"."policy_id" ~ '^[0-9a-f]{56}$'),
	CONSTRAINT "registry_state_utxo_tx_hash_format" CHECK ("registry_state"."utxo_tx_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "registry_state_utxo_index_not_negative" CHECK ("registry_state"."utxo_index" >= 0),
	CONSTRAINT "registry_state_block_hash_format" CHECK ("registry_state"."block_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "registry_state_datum_is_object" CHECK (jsonb_typeof("registry_state"."datum") = 'object'),
	CONSTRAINT "registry_state_undecodable_utxo_format" CHECK ("registry_state"."undecodable_utxo" ~ '^[0-9a-f]{64}#[0-9]{1,5}$')
);
--> statement-breakpoint
ALTER TABLE "title_events" ADD COLUMN "block_height" bigint;--> statement-breakpoint
ALTER TABLE "title_events" ADD COLUMN "tx_index" integer;--> statement-breakpoint
ALTER TABLE "titles" ADD COLUMN "block_height" bigint;--> statement-breakpoint
ALTER TABLE "titles" ADD COLUMN "datum" jsonb;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_audience_org_id_organisations_id_fk" FOREIGN KEY ("audience_org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_title_id_titles_title_id_fk" FOREIGN KEY ("title_id") REFERENCES "public"."titles"("title_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_audience_org_id_id_idx" ON "events" USING btree ("audience_org_id","id");--> statement-breakpoint
CREATE INDEX "events_title_id_subject_id_idx" ON "events" USING btree ("title_id","subject_id");--> statement-breakpoint
-- The feed is append-only for the runtime role: it adds rows and reads them. (The default
-- privileges of 0001 would also let it change and delete them.)
GRANT SELECT, INSERT ON "events" TO clearshade_app;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "events" FROM clearshade_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "registry_state" TO clearshade_app;
