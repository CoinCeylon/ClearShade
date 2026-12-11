-- A member bank's key in the Cardano registry, on its organisation (#43).
--
-- A bank-confirmed listing names the buyer's bank as an organisation; this says which key in the
-- registry is that bank's. One bank per key, banks only. Whether the key is a bank in the registry
-- now is read from the indexed registry, never from this column.
--
-- Grants: none are added. clearshade_app has had SELECT, INSERT, UPDATE and DELETE on
-- `organisations` since 0001, which covers the new column.
ALTER TABLE "organisations" ADD COLUMN "registry_key_hash" text;--> statement-breakpoint
CREATE UNIQUE INDEX "organisations_registry_key_hash_key" ON "organisations" USING btree ("registry_key_hash");--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_registry_key_hash_format" CHECK ("organisations"."registry_key_hash" ~ '^[0-9a-f]{56}$');--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_registry_key_only_for_banks" CHECK ("organisations"."registry_key_hash" IS NULL OR "organisations"."kind" = 'bank');