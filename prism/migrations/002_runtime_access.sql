DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    RETURN;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO prism_app', current_schema());
  GRANT SELECT ON prism_tenants, prism_principals, prism_api_keys TO prism_app;
  -- PostgreSQL requires UPDATE on at least one column for SELECT FOR SHARE.
  GRANT UPDATE (id) ON prism_tenants, prism_principals, prism_api_keys TO prism_app;

  GRANT SELECT, INSERT, UPDATE ON prism_operations, prism_read_windows TO prism_app;
  GRANT SELECT, INSERT, DELETE ON prism_idempotency_claims, prism_outbox, prism_results TO prism_app;
  GRANT SELECT, INSERT ON prism_usage TO prism_app;
END;
$$;
