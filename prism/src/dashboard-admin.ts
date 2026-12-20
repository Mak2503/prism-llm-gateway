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
