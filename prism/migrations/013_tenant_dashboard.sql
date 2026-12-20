ALTER TABLE prism_principals
  ADD COLUMN dashboard_admin boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT dashboard_admin OR kind = 'user');

ALTER TABLE prism_telemetry
  ADD COLUMN tenant_id uuid,
  ADD COLUMN principal_id uuid,
  ADD CONSTRAINT prism_telemetry_owner_pair CHECK ((tenant_id IS NULL) = (principal_id IS NULL));

CREATE INDEX prism_telemetry_tenant_limits ON prism_telemetry (tenant_id, occurred_at DESC)
  WHERE event = 'api.limited' AND tenant_id IS NOT NULL;

CREATE VIEW prism_generation_rejections AS
SELECT tenant_id, principal_id, occurred_at, fields->>'code' AS code,
  occurred_at + (fields->>'retry_after')::integer * interval '1 second' AS retry_at
FROM prism_telemetry
WHERE event = 'api.limited' AND tenant_id IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT ON prism_generation_rejections TO prism_app;
  END IF;
END;
$$;
