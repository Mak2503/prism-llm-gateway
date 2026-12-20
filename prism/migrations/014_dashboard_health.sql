CREATE INDEX prism_telemetry_dashboard_observed ON prism_telemetry (occurred_at, operation_id)
  WHERE event IN ('routing.selected', 'operation.first_output', 'operation.finished',
    'provider.attempt_finished', 'provider.retry_scheduled', 'stream.reconnected');

CREATE VIEW prism_dashboard_observations AS
SELECT o.tenant_id, t.occurred_at, t.event, o.provider,
  CASE WHEN t.fields->>'status' IN ('succeeded', 'failed', 'indeterminate', 'canceled', 'canceled_while_in_flight')
    THEN t.fields->>'status' END AS outcome,
  CASE WHEN t.fields->>'failure_source' IN ('provider', 'gateway', 'moderation', 'unknown')
    THEN t.fields->>'failure_source' END AS failure_source,
  CASE WHEN t.event = 'routing.selected' AND t.fields->>'cache' IN ('hit', 'miss', 'rejected', 'bypass', 'unavailable')
    THEN t.fields->>'cache' END AS cache,
  CASE WHEN t.event = 'routing.selected' AND t.fields->>'routing_source' IN
    ('exact_cache', 'semantic_cache', 'classifier', 'rules', 'model_limit_fallback')
    THEN t.fields->>'routing_source' END AS routing_source,
  CASE WHEN t.event IN ('routing.selected', 'operation.first_output')
    AND t.fields->>'duration_ms' ~ '^[0-9]{1,12}$'
    THEN (t.fields->>'duration_ms')::float8 END AS duration_ms
FROM prism_telemetry t
JOIN prism_operations o ON o.id = t.operation_id AND o.deleted_at IS NULL
WHERE t.event IN ('routing.selected', 'operation.first_output', 'operation.finished',
  'provider.attempt_finished', 'provider.retry_scheduled', 'stream.reconnected');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_app') THEN
    GRANT SELECT ON prism_dashboard_observations TO prism_app;
  END IF;
END;
$$;
