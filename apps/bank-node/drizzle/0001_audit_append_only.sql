-- What Drizzle's schema cannot say (#30). Written by hand; `pnpm db:generate` never touches it.

-- Secrets and keys have exact sizes, and a nonce comes with its commitment or not at all (#65:
-- only a claim-and-pledge loan has them).
ALTER TABLE "claims" ADD CONSTRAINT "claims_sizes" CHECK (
  octet_length("key") = 32
  AND octet_length("claim_secret") = 32
  AND ("nonce" IS NULL OR octet_length("nonce") = 32)
  AND ("claim_commitment" IS NULL OR octet_length("claim_commitment") = 32)
);--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_nonce_with_commitment" CHECK (("nonce" IS NULL) = ("claim_commitment" IS NULL));--> statement-breakpoint
-- A one-time key is a hash and a hardened path, never key material.
ALTER TABLE "one_time_keys" ADD CONSTRAINT "one_time_keys_shape" CHECK (
  "account_index" >= 0
  AND "key_hash" ~ '^[0-9a-f]{56}$'
  AND "derivation_path" = 'm/1852''/1815''/' || "account_index" || '''/0/0'
);--> statement-breakpoint

-- The audit log is append-only for every role: a trigger refuses UPDATE, DELETE and TRUNCATE,
-- and the role that runs the node loses those rights as well.
CREATE FUNCTION "audit_log_is_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is refused', TG_OP USING ERRCODE = 'restrict_violation';
END
$$;--> statement-breakpoint
CREATE TRIGGER "audit_log_no_change" BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION "audit_log_is_append_only"();--> statement-breakpoint
CREATE TRIGGER "audit_log_no_truncate" BEFORE TRUNCATE ON "audit_log"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_log_is_append_only"();--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_log" FROM PUBLIC;--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON "audit_log" FROM CURRENT_USER;
