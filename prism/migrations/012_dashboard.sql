CREATE TABLE prism_dashboard_identities (
  subject uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  UNIQUE (tenant_id, principal_id),
  FOREIGN KEY (tenant_id, principal_id) REFERENCES prism_principals (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE prism_read_windows
  DROP CONSTRAINT prism_read_windows_action_check,
  ADD CONSTRAINT prism_read_windows_action_check CHECK (action IN ('read', 'cancel', 'usage', 'stream', 'dashboard'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT ON prism_dashboard_identities TO prism_app;
  END IF;
END;
$$;
