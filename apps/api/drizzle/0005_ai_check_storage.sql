-- Storage for the AI document check (#41, #42, #60), and who may write what.
--
-- Three roles:
--   clearshade_owner    runs migrations (this file).
--   clearshade_app      the API. It makes a check (title, who asked, `queued`), lists the documents
--                       the check was started on, and may mark a check it could not queue `failed`.
--                       It cannot write an extraction or any part of a report, and it has no right
--                       at all on the two caches.
--   clearshade_worker   the check worker. It reads checks and documents, stores the extraction and
--                       the signed report, and keeps the two caches. It cannot make a check, change
--                       the documents of one, or delete anything.
--
-- A check with status `completed` holds a signed report. A trigger refuses every UPDATE of such a
-- row, for every role, the owner included: a signed report is immutable, and a re-run is a new row.
-- A completed check can still be removed with its title (ON DELETE CASCADE), which only the owner
-- does (the demo reset); neither runtime role may DELETE from ai_checks.
--
-- The roles are made by infra/postgres/init, not here: the owner role cannot create roles. On a
-- database from before this migration, make the worker's role once as a superuser:
-- CREATE ROLE clearshade_worker with LOGIN and a password of its own, and GRANT it CONNECT on the
-- database (infra/postgres/init/01-create-databases.sh shows both statements).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'clearshade_worker') THEN
    RAISE EXCEPTION 'the role clearshade_worker does not exist: create it as a superuser (see infra/postgres/init), then run the migrations again';
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "ai_check_documents" (
	"check_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"type" "document_type" NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "ai_check_documents_pkey" PRIMARY KEY("check_id","type"),
	CONSTRAINT "ai_check_documents_sha256_format" CHECK ("ai_check_documents"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "ai_extraction_cache" (
	"sha256" text NOT NULL,
	"doc_type" "document_type" NOT NULL,
	"prompt_version" text NOT NULL,
	"model" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_extraction_cache_pkey" PRIMARY KEY("sha256","doc_type","prompt_version","model"),
	CONSTRAINT "ai_extraction_cache_sha256_format" CHECK ("ai_extraction_cache"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ai_extraction_cache_key_version_positive" CHECK ("ai_extraction_cache"."key_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "ai_page_cache" (
	"sha256" text NOT NULL,
	"page" integer NOT NULL,
	"version" text NOT NULL,
	"sealed" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_page_cache_pkey" PRIMARY KEY("sha256","page","version"),
	CONSTRAINT "ai_page_cache_sha256_format" CHECK ("ai_page_cache"."sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ai_page_cache_page_positive" CHECK ("ai_page_cache"."page" >= 1),
	CONSTRAINT "ai_page_cache_key_version_positive" CHECK ("ai_page_cache"."key_version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "ai_checks" ADD COLUMN "organisation_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_checks" ADD COLUMN "extraction" jsonb;--> statement-breakpoint
ALTER TABLE "ai_checks" ADD COLUMN "error_type" text;--> statement-breakpoint
ALTER TABLE "ai_check_documents" ADD CONSTRAINT "ai_check_documents_check_id_ai_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."ai_checks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_check_documents" ADD CONSTRAINT "ai_check_documents_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_check_documents_document_id_idx" ON "ai_check_documents" USING btree ("document_id");--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_status_known" CHECK ("ai_checks"."status" IN ('queued', 'extracting', 'extracted', 'needs_review', 'failed', 'completed'));--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_error_type_format" CHECK ("ai_checks"."error_type" ~ '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$');--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_completed_has_report" CHECK (("ai_checks"."status" = 'completed') = ("ai_checks"."report_canonical" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "ai_checks" ADD CONSTRAINT "ai_checks_report_is_whole" CHECK ((
        "ai_checks"."report_canonical" IS NULL AND "ai_checks"."report_json" IS NULL AND "ai_checks"."report_hash" IS NULL
        AND "ai_checks"."signature" IS NULL AND "ai_checks"."signer_public_key" IS NULL AND "ai_checks"."outcome" IS NULL
        AND "ai_checks"."ruleset_version" IS NULL AND "ai_checks"."model_id" IS NULL AND "ai_checks"."completed_at" IS NULL
      ) OR (
        "ai_checks"."report_canonical" IS NOT NULL AND "ai_checks"."report_json" IS NOT NULL AND "ai_checks"."report_hash" IS NOT NULL
        AND "ai_checks"."signature" IS NOT NULL AND "ai_checks"."signer_public_key" IS NOT NULL AND "ai_checks"."outcome" IS NOT NULL
        AND "ai_checks"."ruleset_version" IS NOT NULL AND "ai_checks"."model_id" IS NOT NULL AND "ai_checks"."completed_at" IS NOT NULL
        AND "ai_checks"."extraction" IS NOT NULL
      ));
--> statement-breakpoint
CREATE FUNCTION ai_checks_block_signed_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'completed' THEN
    RAISE EXCEPTION 'a signed check report is immutable' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER ai_checks_signed_is_immutable BEFORE UPDATE ON ai_checks
  FOR EACH ROW EXECUTE FUNCTION ai_checks_block_signed_change();
--> statement-breakpoint
-- The API. 0001 gave it every data right on every table, these included: take them back first.
REVOKE ALL ON ai_checks, ai_check_documents, ai_extraction_cache, ai_page_cache FROM clearshade_app;
--> statement-breakpoint
GRANT SELECT ON ai_checks, ai_check_documents TO clearshade_app;
--> statement-breakpoint
-- A new check: these columns and no others. `id` and `status` take their defaults (a new ID, `queued`).
GRANT INSERT (title_id, requested_by, organisation_id, created_at) ON ai_checks TO clearshade_app;
--> statement-breakpoint
-- To mark a check that could not be queued as failed. With the constraints above, this cannot make
-- a check `completed` (that needs a report, which the API cannot write) or change one that is.
GRANT UPDATE (status, error_type) ON ai_checks TO clearshade_app;
--> statement-breakpoint
GRANT INSERT ON ai_check_documents TO clearshade_app;
--> statement-breakpoint
-- The check worker.
GRANT SELECT ON ai_checks, ai_check_documents, documents TO clearshade_worker;
--> statement-breakpoint
GRANT UPDATE (status, extraction, error_type, outcome, report_json, report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at) ON ai_checks TO clearshade_worker;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON ai_extraction_cache, ai_page_cache TO clearshade_worker;
