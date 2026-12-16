ALTER TABLE prism_operations
  ADD COLUMN auto_route boolean NOT NULL DEFAULT false,
  ADD COLUMN routing_started_at timestamptz,
  ADD COLUMN routing_source text;

CREATE TABLE prism_routing_cache (
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  version text NOT NULL,
  fingerprint bytea NOT NULL,
  model text NOT NULL,
  embedding bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, principal_id, version, fingerprint),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES prism_principals (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX prism_routing_cache_owner_expiry
  ON prism_routing_cache (tenant_id, principal_id, version, expires_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON prism_routing_cache TO prism_app;
  END IF;
END;
$$;
