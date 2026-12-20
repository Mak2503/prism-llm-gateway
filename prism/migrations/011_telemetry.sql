CREATE TABLE prism_telemetry (
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event text NOT NULL,
  request_id uuid,
  operation_id uuid,
  fields jsonb NOT NULL
);

CREATE INDEX prism_telemetry_occurred_at ON prism_telemetry (occurred_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT INSERT, DELETE ON prism_telemetry TO prism_app;
    GRANT SELECT (occurred_at) ON prism_telemetry TO prism_app;
  END IF;
END;
$$;
