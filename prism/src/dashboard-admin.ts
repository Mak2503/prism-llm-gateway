import type { Request } from 'express';
import type { PoolClient } from 'pg';
import { tenantLimits } from './admission.js';
import type { Identity } from './auth.js';
import { ApiError } from './errors.js';

const principalsPerPage = 12;

export async function tenantOverview(client: PoolClient, owner: Identity, request: Request) {
  const { days = '7', page = '1' } = request.query;
  if (typeof days !== 'string' || !['7', '14', '30'].includes(days) ||
      typeof page !== 'string' || !/^\d{1,3}$/.test(page) || +page < 1) {
    throw new ApiError(400, 'invalid_dashboard_filter', 'Choose a supported range and page.');
  }

  const { rows: [usage] } = await client.query(`
    WITH bounds AS (
      SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS day_start
    )
    SELECT t.name AS tenant, now() AS observed_at, day_start + interval '24 hours' AS resets_at,
      count(o.id) FILTER (WHERE accepted_at >= day_start)::int AS today_requests,
      count(o.id) FILTER (WHERE terminal_at IS NULL)::int AS active_operations,
      coalesce(sum(u.input_tokens::bigint + u.output_tokens) FILTER (WHERE accepted_at >= day_start), 0)::float8 AS today_tokens,
      coalesce(sum(o.reserved_tokens) FILTER (WHERE accepted_at >= day_start AND u.operation_id IS NULL), 0)::float8 AS today_reserved_tokens,
      count(o.id) FILTER (WHERE accepted_at >= day_start - ($2::integer - 1) * interval '24 hours')::int AS requests,
      count(o.id) FILTER (WHERE accepted_at >= day_start - ($2::integer - 1) * interval '24 hours' AND o.status = 'succeeded')::int AS succeeded,
      coalesce(sum(u.input_tokens) FILTER (WHERE accepted_at >= day_start - ($2::integer - 1) * interval '24 hours'), 0)::float8 AS input_tokens,
      coalesce(sum(u.output_tokens) FILTER (WHERE accepted_at >= day_start - ($2::integer - 1) * interval '24 hours'), 0)::float8 AS output_tokens,
      count(o.id) FILTER (WHERE accepted_at >= day_start - ($2::integer - 1) * interval '24 hours' AND u.estimated)::int AS estimated_operations
    FROM prism_tenants t CROSS JOIN bounds
    LEFT JOIN prism_operations o ON o.tenant_id = t.id
      AND (o.accepted_at >= day_start - ($2::integer - 1) * interval '24 hours' OR o.terminal_at IS NULL)
    LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
    WHERE t.id = $1 GROUP BY t.name, day_start
  `, [owner.tenant_id, +days]);

  const { rows: principals } = await client.query(`
    SELECT p.id, p.name, p.kind, p.disabled_at IS NOT NULL AS disabled,
      count(o.id)::int AS requests, count(o.id) FILTER (WHERE o.status = 'succeeded')::int AS succeeded,
      coalesce(sum(u.input_tokens), 0)::float8 AS input_tokens,
      coalesce(sum(u.output_tokens), 0)::float8 AS output_tokens,
      count(o.id) FILTER (WHERE u.estimated)::int AS estimated_operations
    FROM prism_principals p
    LEFT JOIN prism_operations o ON (o.tenant_id, o.principal_id) = (p.tenant_id, p.id)
      AND o.accepted_at >= ((now() AT TIME ZONE 'UTC')::date - ($2::integer - 1))::timestamp AT TIME ZONE 'UTC'
    LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
    WHERE p.tenant_id = $1 GROUP BY p.tenant_id, p.id
    ORDER BY requests DESC, p.name, p.id LIMIT $3 OFFSET $4
  `, [owner.tenant_id, +days, principalsPerPage + 1, (+page - 1) * principalsPerPage]);

  const { rows: rejections } = await client.query(`
    SELECT r.occurred_at, r.code, r.retry_at, p.name,
      count(*) OVER ()::int AS total
    FROM prism_generation_rejections r
    LEFT JOIN prism_principals p ON (p.tenant_id, p.id) = (r.tenant_id, r.principal_id)
    WHERE r.tenant_id = $1 AND r.occurred_at >= now() - interval '168 hours'
    ORDER BY r.occurred_at DESC LIMIT 20
  `, [owner.tenant_id]);

  return {
    usage,
    limits: { requests: tenantLimits.daily, tokens: tenantLimits.tokens, active: tenantLimits.concurrency },
    principals: principals.slice(0, principalsPerPage),
    has_more: principals.length > principalsPerPage,
    rejection_count: rejections[0]?.total ?? 0,
    rejections: rejections.map(({ total: _total, ...event }) => event),
  };
}

export async function tenantHealth(client: PoolClient, owner: Identity, live: boolean, request: Request) {
  const { hours = '24' } = request.query;
  if (typeof hours !== 'string' || !['1', '24', '168'].includes(hours)) {
    throw new ApiError(400, 'invalid_dashboard_filter', 'Choose a health window of 1 hour, 24 hours, or 7 days.');
  }
  const { rows: [health] } = await client.query(`
    WITH recent AS MATERIALIZED (
      SELECT event, provider, occurred_at, outcome, failure_source, cache, routing_source, duration_ms
      FROM prism_dashboard_observations
      WHERE tenant_id = $1 AND occurred_at >= now() - $2::integer * interval '1 hour'
    ), routing AS (
      SELECT count(*)::int AS decisions,
        count(*) FILTER (WHERE cache = 'hit')::int AS hits,
        count(*) FILTER (WHERE cache = 'miss')::int AS misses,
        count(*) FILTER (WHERE cache = 'rejected')::int AS rejected,
        count(*) FILTER (WHERE cache = 'bypass')::int AS bypassed,
        count(*) FILTER (WHERE cache = 'unavailable')::int AS unavailable,
        count(*) FILTER (WHERE routing_source = 'rules')::int AS rules,
        count(*) FILTER (WHERE routing_source = 'model_limit_fallback')::int AS model_fallbacks,
        count(duration_ms)::int AS timed_samples,
        round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)) AS p95_ms
      FROM recent WHERE event = 'routing.selected'
    ), operations AS (
      SELECT count(*) FILTER (WHERE outcome = 'succeeded')::int AS succeeded,
        count(*) FILTER (WHERE outcome = 'failed')::int AS failed,
        count(*) FILTER (WHERE outcome = 'indeterminate')::int AS indeterminate,
        count(*) FILTER (WHERE failure_source = 'provider' AND outcome IN ('failed', 'indeterminate'))::int AS provider_failures,
        count(*) FILTER (WHERE failure_source = 'gateway' AND outcome IN ('failed', 'indeterminate'))::int AS gateway_failures,
        count(*) FILTER (WHERE failure_source = 'moderation' AND outcome IN ('failed', 'indeterminate'))::int AS moderation_failures,
        count(*) FILTER (WHERE outcome IN ('failed', 'indeterminate')
          AND coalesce(failure_source, 'unknown') = 'unknown')::int AS unknown_failures
      FROM recent WHERE event = 'operation.finished'
    ), providers AS (
      SELECT p.provider, p.configured, p.unit,
        max(r.occurred_at) AS last_sample_at,
        count(r.event)::int AS samples,
        count(*) FILTER (WHERE r.outcome = 'succeeded')::int AS succeeded,
        count(*) FILTER (WHERE r.failure_source = 'provider')::int AS provider_failures,
        count(*) FILTER (WHERE r.failure_source = 'gateway')::int AS gateway_failures,
        count(*) FILTER (WHERE r.failure_source = 'moderation')::int AS moderation_failures,
        count(*) FILTER (WHERE r.failure_source = 'unknown')::int AS unknown_outcomes,
        count(*) FILTER (WHERE r.outcome IN ('canceled', 'canceled_while_in_flight'))::int AS canceled
      FROM (VALUES ('fixture', true, 'operations', 'operation.finished'),
                   ('openrouter', $3::boolean, 'attempts', 'provider.attempt_finished')) AS p(provider, configured, unit, event)
      LEFT JOIN recent r ON r.provider = p.provider AND r.event = p.event
      GROUP BY p.provider, p.configured, p.unit
    ), first_output AS (
      SELECT count(duration_ms)::int AS samples,
        round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)) AS p95_ms
      FROM recent WHERE event = 'operation.first_output'
    ), queue AS (
      SELECT count(*)::int AS waiting,
        round(extract(epoch FROM now() - min(o.accepted_at)) * 1000)::float8 AS oldest_wait_ms
      FROM prism_outbox b JOIN prism_operations o ON o.id = b.operation_id
      WHERE o.tenant_id = $1 AND o.deleted_at IS NULL AND o.terminal_at IS NULL
        AND o.routing_started_at IS NULL AND o.attempt_count = 0
    )
    SELECT now() AS observed_at, $2::integer AS window_hours,
      to_jsonb(routing) AS routing, to_jsonb(operations) AS operations,
      (SELECT jsonb_agg(providers ORDER BY provider DESC) FROM providers) AS providers,
      to_jsonb(first_output) AS first_output, to_jsonb(queue) AS queue,
      (SELECT count(*)::int FROM recent WHERE event = 'provider.retry_scheduled') AS retries_scheduled,
      (SELECT count(*)::int FROM recent WHERE event = 'stream.reconnected') AS stream_reconnects
    FROM routing, operations, first_output, queue
  `, [owner.tenant_id, +hours, live]);
  return health;
}
