ALTER TABLE prism_operations ADD COLUMN deleted_at timestamptz, ADD COLUMN idempotency_key_hash bytea;

UPDATE prism_operations o SET idempotency_key_hash = sha256(convert_to(c.idempotency_key::text, 'UTF8'))
FROM prism_idempotency_claims c WHERE c.operation_id = o.id;

CREATE TABLE prism_deletion_journal (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  journal_id uuid NOT NULL
);

CREATE TABLE prism_deleted_operations (
  operation_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  deleted_at timestamptz NOT NULL,
  idempotency_key_hash bytea
);

CREATE INDEX prism_deleted_operations_key ON prism_deleted_operations (tenant_id, principal_id, idempotency_key_hash);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT ON prism_deleted_operations TO prism_app;
  END IF;
END;
$$;
