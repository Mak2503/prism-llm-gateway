import type { Pool, PoolClient } from 'pg';
import type { Identity } from './auth.js';
import { afterCommit, transaction } from './db.js';

type Fields = {
  request_id?: string;
  operation_id?: string;
  attempt_no?: number;
  model?: string;
  provider?: string;
  routing_source?: string;
  cache?: 'hit' | 'miss' | 'rejected' | 'bypass' | 'unavailable';
  status?: string | number;
  code?: string;
  failure_source?: 'provider' | 'gateway' | 'moderation' | 'unknown';
  duration_ms?: number;
  queue_wait_ms?: number;
  delay_ms?: number;
  retry_after?: number;
  input_tokens?: number;
  output_tokens?: number;
  estimated?: boolean;
  route?: string;
  method?: string;
  stage?: string;
};

export function logEvent(event: string, fields: Fields = {}, level: 'info' | 'error' = 'info') {
  const line = JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields });
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function safeCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,32}$/.test(code) ? code : 'UNKNOWN';
}

export function failureSource(code: string): Fields['failure_source'] {
  if (code === 'provider_acceptance_unknown') return 'unknown';
  if (code === 'policy_blocked' || code === 'moderation_unavailable') return 'moderation';
  if ((code.startsWith('provider_') && code !== 'provider_unavailable') || code === 'invalid_provider_output') return 'provider';
  return 'gateway';
}

export async function recordEvent(client: PoolClient, event: string, fields: Fields, owner?: Identity) {
  const { request_id, operation_id, ...metadata } = fields;
  await client.query(`
    INSERT INTO prism_telemetry (event, request_id, operation_id, fields, tenant_id, principal_id)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [event, request_id ?? null, operation_id ?? null, metadata, owner?.tenant_id ?? null, owner?.principal_id ?? null]);
  afterCommit(client, () => logEvent(event, fields));
}

export async function observeGateway(pool: Pool, event: string, fields: Fields, owner?: Identity) {
  try {
    await transaction(pool, (client) => recordEvent(client, event, fields, owner));
  } catch (error) {
    logEvent(event, fields);
    logEvent('gateway.telemetry_failed', { code: safeCode(error), request_id: fields.request_id }, 'error');
  }
}

export async function readMetrics(client: PoolClient, hours: number) {
  const { rows: [metrics] } = await client.query(`
    WITH bounds AS (
      SELECT now() AS observed_at, now() - $1::integer * interval '1 hour' AS since
    ), recent AS MATERIALIZED (
      SELECT event, fields FROM prism_telemetry, bounds WHERE occurred_at >= since
    ), queue AS (
      SELECT count(*)::int AS pending,
        round(extract(epoch FROM (clock_timestamp() - min(o.accepted_at))) * 1000)::float8 AS oldest_wait_ms
      FROM prism_outbox b JOIN prism_operations o ON o.id = b.operation_id WHERE o.provider_started_at IS NULL
    ), queue_timing AS (
      SELECT count(*)::int AS samples,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY (fields->>'queue_wait_ms')::float8) AS p95_wait_ms
      FROM recent WHERE event = 'operation.started'
    ), routing AS (
      SELECT count(*) FILTER (WHERE fields->>'cache' = 'hit')::int AS hits,
        count(*) FILTER (WHERE fields->>'cache' = 'miss')::int AS misses,
        count(*) FILTER (WHERE fields->>'cache' = 'rejected')::int AS rejected,
        count(*) FILTER (WHERE fields->>'cache' = 'bypass')::int AS bypasses,
        count(*) FILTER (WHERE fields->>'cache' = 'unavailable')::int AS unavailable,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY (fields->>'duration_ms')::float8) AS p95_latency_ms
      FROM recent WHERE event = 'routing.selected'
    ), operations AS (
      SELECT model, provider, CASE WHEN deleted_at IS NOT NULL THEN 'deleted' ELSE status END AS status, count(*)::int AS count
      FROM prism_operations, bounds WHERE accepted_at >= since GROUP BY 1, 2, 3
    ), attempts AS (
      SELECT provider, model, coalesce(outcome, 'in_flight') AS outcome, count(*)::int AS count,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY (extract(epoch FROM finished_at - started_at) * 1000)::float8) AS p95_duration_ms
      FROM prism_provider_attempts, bounds WHERE started_at >= since GROUP BY 1, 2, 3
    ), usage AS (
      SELECT coalesce(sum(u.input_tokens), 0)::float8 AS input_tokens, coalesce(sum(u.output_tokens), 0)::float8 AS output_tokens,
        count(*) FILTER (WHERE u.estimated)::int AS estimated_operations
      FROM prism_operations o JOIN prism_accounted_usage u ON u.operation_id = o.id CROSS JOIN bounds WHERE o.accepted_at >= since
    ), quota AS (
      SELECT fields->>'code' AS code, count(*)::int AS count FROM recent WHERE event = 'api.limited' GROUP BY 1
    ), failures AS (
      SELECT fields->>'failure_source' AS source, count(*)::int AS count FROM recent
      WHERE event = 'operation.finished' AND fields ? 'failure_source' GROUP BY 1
    )
    SELECT $1::integer AS window_hours, bounds.observed_at,
      to_jsonb(queue) || to_jsonb(queue_timing) AS queue,
      to_jsonb(routing) || jsonb_build_object('hit_rate', hits::float8 / nullif(hits + misses + rejected, 0)) AS routing,
      coalesce((SELECT jsonb_agg(operations ORDER BY provider, model, status) FROM operations), '[]') AS operations,
      coalesce((SELECT jsonb_agg(attempts ORDER BY provider, model, outcome) FROM attempts), '[]') AS provider_attempts,
      coalesce((SELECT jsonb_object_agg(code, count) FROM quota), '{}') AS quota_rejections,
      coalesce((SELECT jsonb_object_agg(source, count) FROM failures), '{}') AS operation_failures,
      (SELECT count(*)::int FROM recent WHERE event = 'provider.retry_scheduled') AS retries_scheduled,
      (SELECT count(*)::int FROM recent WHERE event = 'stream.reconnected') AS stream_reconnects,
      (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY (fields->>'duration_ms')::float8)
         FROM recent WHERE event = 'operation.first_output') AS first_output_p95_ms,
      to_jsonb(usage) AS usage
    FROM bounds, queue, queue_timing, routing, usage
  `, [hours]);
  return metrics;
}
