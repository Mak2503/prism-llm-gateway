import type { PoolClient } from 'pg';
import type { Identity } from './auth.js';
import { ApiError } from './errors.js';

export const principalLimits = { name: 'principal', minute: 5, burst: 2, daily: 5, concurrency: 1, tokens: 50_000 } as const;

export const tenantLimits = { name: 'tenant', minute: 20, burst: 5, daily: 50, concurrency: 10, tokens: 500_000 } as const;

const scopes = [
  principalLimits,
  tenantLimits,
  { name: 'model', minute: 30, burst: 10, daily: 50, concurrency: 10, tokens: 500_000 },
  { name: 'provider', minute: 30, burst: 10, daily: 50, concurrency: 10, tokens: 500_000 },
  { name: 'global', minute: 30, burst: 10, daily: 50, concurrency: 10, tokens: 500_000 },
] as const;

export async function lockAdmission(client: PoolClient) {
  // The capstone uses a single writer and a small cohort. This lock covers both claims and admission.
  await client.query('SELECT pg_advisory_xact_lock(6147258, 1)');
}

export async function checkAdmission(
  client: PoolClient, identity: Identity, requestedTokens: number, now: Date, route: { model: string; provider: string },
  modelOnly = false,
) {
  const applicableLimits = modelOnly ? scopes.filter(({ name }) => name === 'model') : scopes;
  const { rows } = await client.query<{
    scope: string; minute: number; burst: number; daily: number; concurrency: number; tokens: number;
    minute_reset: Date | null; burst_reset: Date | null;
  }>(`
    WITH windows AS (
      SELECT $1::timestamptz AS instant, date_trunc('day', $1::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS day_start
    )
    SELECT scope,
      (count(o.id) FILTER (WHERE o.accepted_at > instant - interval '1 minute'))::int AS minute,
      (count(o.id) FILTER (WHERE o.accepted_at > instant - interval '1 second'))::int AS burst,
      (count(o.id) FILTER (WHERE o.accepted_at >= day_start))::int AS daily,
      (count(o.id) FILTER (WHERE o.terminal_at IS NULL))::int AS concurrency,
      coalesce(sum(coalesce(u.input_tokens::bigint + u.output_tokens, o.reserved_tokens))
        FILTER (WHERE o.accepted_at >= day_start), 0)::float8 AS tokens,
      min(o.accepted_at + interval '1 minute') FILTER (WHERE o.accepted_at > instant - interval '1 minute') AS minute_reset,
      min(o.accepted_at + interval '1 second') FILTER (WHERE o.accepted_at > instant - interval '1 second') AS burst_reset
    FROM windows
    CROSS JOIN unnest($2::text[]) AS scope
    LEFT JOIN prism_operations o ON (o.accepted_at >= day_start OR o.accepted_at > instant - interval '1 minute'
      OR o.terminal_at IS NULL) AND CASE scope
      WHEN 'principal' THEN (o.tenant_id, o.principal_id) = ($3::uuid, $4::uuid)
      WHEN 'tenant' THEN o.tenant_id = $3::uuid
      WHEN 'model' THEN o.model = $5
      WHEN 'provider' THEN o.provider = $6
      WHEN 'global' THEN true END
    LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
    GROUP BY scope
  `, [now, applicableLimits.map(({ name }) => name), identity.tenant_id, identity.principal_id, route.model, route.provider]);

  const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  for (const limit of applicableLimits) {
    const usage = rows.find(({ scope }) => scope === limit.name)!;
    const reset = Math.max(
      usage.minute >= limit.minute ? usage.minute_reset!.getTime() : 0,
      usage.burst >= limit.burst ? usage.burst_reset!.getTime() : 0,
      usage.daily >= limit.daily ? nextDay : 0,
    );
    if (reset) throw new ApiError(429, 'rate_limit', 'The generation request allowance is exhausted.', true, secondsUntil(reset, now));
    if (usage.concurrency >= limit.concurrency) {
      throw new ApiError(429, 'concurrency_limit', 'All generation slots are in use.', true);
    }
    if (usage.tokens + requestedTokens > limit.tokens) {
      throw new ApiError(429, 'budget_limit', 'The token allowance is exhausted.', true, secondsUntil(nextDay, now));
    }
  }
}

function secondsUntil(reset: number, now: Date) {
  return Math.max(1, Math.ceil((reset - now.getTime()) / 1_000));
}

const recoveryLimits = { read: 120, cancel: 30, usage: 30, stream: 30, dashboard: 30 };

export async function checkRecovery(client: PoolClient, identity: Identity, action: keyof typeof recoveryLimits) {
  const { rows: [window] } = await client.query<{ count: number; retry_after: number }>(`
    INSERT INTO prism_read_windows (tenant_id, principal_id, action, window_start, count)
    VALUES ($1, $2, $3, date_trunc('minute', clock_timestamp()), 1)
    ON CONFLICT (tenant_id, principal_id, action) DO UPDATE SET
      count = CASE WHEN prism_read_windows.window_start < excluded.window_start THEN 1
                   ELSE least(prism_read_windows.count + 1, $4::int + 1) END,
      window_start = greatest(prism_read_windows.window_start, excluded.window_start)
    RETURNING count, greatest(1, ceil(extract(epoch FROM window_start + interval '1 minute' - clock_timestamp())))::int AS retry_after
  `, [identity.tenant_id, identity.principal_id, action, recoveryLimits[action]]);
  if (window.count > recoveryLimits[action]) {
    return new ApiError(429, 'rate_limit', 'The recovery request allowance is exhausted.', true, window.retry_after);
  }
}
