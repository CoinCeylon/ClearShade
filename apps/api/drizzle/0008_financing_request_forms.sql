-- The two forms of a financing request, and the code a bank declines with (#43).
--
-- Numbered 0008: 0007 is the platform's, for #32, made on another branch at the same time. This
-- migration changes `financing_requests` only and needs nothing of 0007.
--
-- A request is against a title (as before: its title and its completed check) or against an invoice
-- (the uploaded invoice, the carrier's code and the bill number, with no title and no check). One
-- constraint keeps each row to one form. Still no column for an amount, a tenor or a client.
--
-- Grants: none are added. The API's role (clearshade_app) has had SELECT, INSERT, UPDATE and DELETE
-- on this table since 0001, which covers the new columns; the check worker's role
-- (clearshade_worker) has no right on it and gets none.
ALTER TABLE "financing_requests" ALTER COLUMN "title_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "financing_requests" ALTER COLUMN "check_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD COLUMN "instrument" text DEFAULT 'title' NOT NULL;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD COLUMN "invoice_document_id" uuid;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD COLUMN "carrier_code" text;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD COLUMN "bl_number" text;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD COLUMN "decline_reason" text;--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_invoice_document_id_documents_id_fk" FOREIGN KEY ("invoice_document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "financing_requests_exporter_org_id_idx" ON "financing_requests" USING btree ("exporter_org_id");--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_instrument_known" CHECK ("financing_requests"."instrument" IN ('title', 'invoice'));--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_one_form" CHECK ((
        "financing_requests"."instrument" = 'title' AND "financing_requests"."title_id" IS NOT NULL AND "financing_requests"."check_id" IS NOT NULL
        AND "financing_requests"."invoice_document_id" IS NULL AND "financing_requests"."carrier_code" IS NULL AND "financing_requests"."bl_number" IS NULL
      ) OR (
        "financing_requests"."instrument" = 'invoice' AND "financing_requests"."title_id" IS NULL AND "financing_requests"."check_id" IS NULL
        AND "financing_requests"."invoice_document_id" IS NOT NULL AND "financing_requests"."carrier_code" IS NOT NULL AND "financing_requests"."bl_number" IS NOT NULL
      ));--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_carrier_code_format" CHECK ("financing_requests"."carrier_code" ~ '^[A-Z0-9]{2,10}$');--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_bl_number_length" CHECK (char_length("financing_requests"."bl_number") BETWEEN 1 AND 64);--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_decline_reason_known" CHECK ("financing_requests"."decline_reason" IN ('already_financed', 'verification_failed', 'declined'));--> statement-breakpoint
ALTER TABLE "financing_requests" ADD CONSTRAINT "financing_requests_reason_only_when_declined" CHECK ("financing_requests"."decline_reason" IS NULL OR "financing_requests"."status" = 'declined');