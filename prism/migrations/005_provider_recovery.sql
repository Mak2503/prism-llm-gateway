ALTER TABLE prism_operations
  ADD COLUMN routing_lease_id uuid,
  ADD COLUMN routing_lease_until timestamptz,
  ADD COLUMN next_attempt_at timestamptz,
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 0,
  DROP CONSTRAINT prism_operations_status_check,
  ADD CONSTRAINT prism_operations_status_check
    CHECK (status IN ('accepted', 'succeeded', 'canceled', 'failed', 'indeterminate'));

CREATE TABLE prism_provider_attempts (
  operation_id uuid NOT NULL REFERENCES prism_operations (id) ON DELETE CASCADE,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  model text NOT NULL,
  provider text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text,
  provider_request_id text,
  PRIMARY KEY (operation_id, attempt_no),
  CHECK ((finished_at IS NULL) = (outcome IS NULL))
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT, INSERT, UPDATE ON prism_provider_attempts TO prism_app;
  END IF;
END;
$$;
