CREATE TABLE prism_usage_reconciliation (
  operation_id uuid PRIMARY KEY,
  attempt_no integer NOT NULL,
  lookup_after timestamptz NOT NULL DEFAULT clock_timestamp(),
  lookup_count integer NOT NULL DEFAULT 0 CHECK (lookup_count >= 0),
  completed_at timestamptz,
  input_tokens integer CHECK (input_tokens >= 0),
  output_tokens integer CHECK (output_tokens >= 0),
  FOREIGN KEY (operation_id, attempt_no) REFERENCES prism_provider_attempts (operation_id, attempt_no) ON DELETE CASCADE,
  CHECK ((input_tokens IS NULL) = (output_tokens IS NULL)),
  CHECK (input_tokens IS NULL OR completed_at IS NOT NULL)
);

CREATE INDEX prism_usage_reconciliation_due ON prism_usage_reconciliation (lookup_after) WHERE completed_at IS NULL;

INSERT INTO prism_usage_reconciliation (operation_id, attempt_no)
SELECT o.id, a.attempt_no FROM prism_operations o
JOIN prism_usage u ON u.operation_id = o.id
JOIN prism_provider_attempts a ON (a.operation_id, a.attempt_no) = (o.id, o.attempt_count)
WHERE u.estimated AND a.provider = 'openrouter' AND a.provider_request_id IS NOT NULL;

CREATE VIEW prism_accounted_usage AS
SELECT u.operation_id, COALESCE(r.input_tokens, u.input_tokens) AS input_tokens,
  COALESCE(r.output_tokens, u.output_tokens) AS output_tokens,
  u.estimated AND r.input_tokens IS NULL AS estimated
FROM prism_usage u LEFT JOIN prism_usage_reconciliation r USING (operation_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT, INSERT, UPDATE ON prism_usage_reconciliation TO prism_app;
    GRANT SELECT ON prism_accounted_usage TO prism_app;
  END IF;
END;
$$;
