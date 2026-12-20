import { Router, type Request } from 'express';
import type { Pool, PoolClient } from 'pg';
import { checkRecovery, principalLimits } from './admission.js';
import { authenticate, uuid, type Identity } from './auth.js';
import { tenantHealth, tenantOverview } from './dashboard-admin.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { availableModels, selectModel } from './models.js';
import { readUsage } from './operations.js';

type Supabase = { url: string; publishableKey: string; request?: typeof fetch };
export type DashboardSettings = { localKeys: boolean; supabase?: Supabase };

export function dashboardSettings(): DashboardSettings {
  const localKeys = process.env.PRISM_DASHBOARD_LOCAL_KEYS === '1';
  const url = process.env.PRISM_SUPABASE_URL;
  const publishableKey = process.env.PRISM_SUPABASE_PUBLISHABLE_KEY;
  if (!url && !publishableKey) return { localKeys };
  if (!url || !publishableKey || !/^sb_publishable_[\w-]+$/.test(publishableKey)) {
    throw new Error('Set PRISM_SUPABASE_URL and a Supabase publishable key to enable dashboard sign-in.');
  }
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new Error('PRISM_SUPABASE_URL must be an HTTPS project origin.');
  }
  return { localKeys, supabase: { url: endpoint.origin, publishableKey } };
}

async function verifySession(supabase: Supabase, authorization: string) {
  const unauthenticated = new ApiError(401, 'unauthorized', 'Sign in again to view the dashboard.');
  let response: Awaited<ReturnType<typeof fetch>>;
  try {
    response = await (supabase.request ?? fetch)(new URL('/auth/v1/user', supabase.url), {
      headers: { apikey: supabase.publishableKey, Authorization: authorization },
      signal: AbortSignal.timeout(3_000), redirect: 'error',
    });
  } catch {
    throw new ApiError(503, 'auth_unavailable', 'Dashboard sign-in is temporarily unavailable.', true);
  }
  if (response.status === 401 || response.status === 403) throw unauthenticated;
  if (!response.ok) throw new ApiError(503, 'auth_unavailable', 'Dashboard sign-in is temporarily unavailable.', true);
  const user: { id?: unknown; factors?: { status?: string }[] } | null = await response.json();
  if (typeof user?.id !== 'string' || !uuid.test(user.id)) throw unauthenticated;

  // Read assurance only after Supabase Auth verifies this same bearer token.
  let mfa = false;
  try {
    const payload = JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString('utf8'));
    mfa = payload?.sub === user.id && payload.aal === 'aal2' &&
      Array.isArray(user.factors) && user.factors.some((factor) => factor?.status === 'verified');
  } catch {
    // A missing or invalid assurance claim never grants elevated access.
  }
  return { subject: user.id, mfa };
}

type DashboardIdentity = Identity & { dashboard_admin?: boolean };

const statuses = ['accepted', 'running', 'retry_wait', 'succeeded', 'failed', 'canceled', 'indeterminate'];
const pageSize = 8;
const displayedStatus = `CASE WHEN o.terminal_at IS NOT NULL THEN o.status WHEN o.next_attempt_at IS NOT NULL THEN 'retry_wait'
  WHEN o.provider_started_at IS NOT NULL OR o.routing_started_at IS NOT NULL THEN 'running' ELSE 'accepted' END`;

async function overview(client: PoolClient, owner: DashboardIdentity, live: boolean, request: Request) {
  const { days = '7', model, status, page = '1' } = request.query;
  if (typeof days !== 'string' || !['7', '14', '30'].includes(days) ||
      typeof page !== 'string' || !/^\d{1,3}$/.test(page) || +page < 1 ||
      (model !== undefined && (typeof model !== 'string' || !model || !selectModel(model, true))) ||
      (status !== undefined && (typeof status !== 'string' || !statuses.includes(status)))) {
    throw new ApiError(400, 'invalid_dashboard_filter', 'Choose a supported range, model, status, and page.');
  }
  const scope = [owner.tenant_id, owner.principal_id];
  const { rows: [profile] } = await client.query(`
    SELECT p.name AS name, t.name AS tenant, clock_timestamp() AS observed_at,
      (date_trunc('day', now() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC' AS resets_at,
      (SELECT count(*)::int FROM prism_operations o
        WHERE (o.tenant_id, o.principal_id) = ($1, $2) AND o.terminal_at IS NULL) AS active
    FROM prism_principals p JOIN prism_tenants t ON t.id = p.tenant_id
    WHERE (p.tenant_id, p.id) = ($1, $2)
  `, scope);
  const today = await readUsage(client, owner);
  const { rows: activity } = await client.query(`
    WITH days AS (
      SELECT day::date FROM generate_series((now() AT TIME ZONE 'UTC')::date - ($3::integer - 1),
        (now() AT TIME ZONE 'UTC')::date, interval '1 day') AS day
    ), totals AS (
      SELECT (o.accepted_at AT TIME ZONE 'UTC')::date AS day, count(*)::int AS requests,
        count(*) FILTER (WHERE o.status = 'succeeded')::int AS succeeded,
        coalesce(sum(u.input_tokens), 0)::float8 AS input_tokens, coalesce(sum(u.output_tokens), 0)::float8 AS output_tokens,
        coalesce(bool_or(u.estimated), false) AS estimated
      FROM prism_operations o LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
      WHERE (o.tenant_id, o.principal_id) = ($1, $2) AND o.deleted_at IS NULL
        AND o.accepted_at >= ((SELECT min(day) FROM days)::timestamp AT TIME ZONE 'UTC')
        AND ($4::text IS NULL OR o.model = $4)
      GROUP BY 1
    )
    SELECT days.day::text AS day, coalesce(requests, 0) AS requests, coalesce(succeeded, 0) AS succeeded,
      coalesce(input_tokens, 0) AS input_tokens, coalesce(output_tokens, 0) AS output_tokens,
      coalesce(estimated, false) AS estimated
    FROM days LEFT JOIN totals USING (day) ORDER BY days.day
  `, [...scope, +days, model ?? null]);

  const { rows: operations } = await client.query(`
    SELECT o.id, o.model, o.provider, ${displayedStatus} AS status, o.accepted_at, o.terminal_at, o.attempt_count,
      o.routing_source, u.input_tokens, u.output_tokens, u.estimated
    FROM prism_operations o LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
    WHERE (o.tenant_id, o.principal_id) = ($1, $2) AND o.deleted_at IS NULL
      AND o.accepted_at >= (((now() AT TIME ZONE 'UTC')::date - ($3::integer - 1))::timestamp AT TIME ZONE 'UTC')
      AND ($4::text IS NULL OR o.model = $4) AND ($5::text IS NULL OR ${displayedStatus} = $5)
    ORDER BY o.accepted_at DESC, o.id DESC LIMIT $6 OFFSET $7
  `, [...scope, +days, model ?? null, status ?? null, pageSize + 1, (+page - 1) * pageSize]);

  return {
    profile: { ...profile, dashboard_admin: owner.dashboard_admin === true }, today, activity, operations: operations.slice(0, pageSize), has_more: operations.length > pageSize,
    limits: { requests: principalLimits.daily, tokens: principalLimits.tokens, active: principalLimits.concurrency },
    models: availableModels(live).map(({ model, provider, contextTokens, capabilities }) => ({ model, provider, context_tokens: contextTokens, capabilities })),
  };
}

async function operationDetail(client: PoolClient, owner: Identity, id: string) {
  if (!uuid.test(id)) throw new ApiError(404, 'not_found', 'Operation not found.');
  const { rows: [operation] } = await client.query(`
    SELECT o.id, o.model, o.provider, ${displayedStatus} AS status, o.accepted_at, o.terminal_at, o.attempt_count,
      o.routing_source, u.input_tokens, u.output_tokens, u.estimated, r.error_code
    FROM prism_operations o LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
    LEFT JOIN prism_results r ON r.operation_id = o.id AND o.terminal_at + interval '24 hours' > clock_timestamp()
    WHERE (o.id, o.tenant_id, o.principal_id) = ($1, $2, $3) AND o.deleted_at IS NULL
  `, [id, owner.tenant_id, owner.principal_id]);
  if (!operation) throw new ApiError(404, 'not_found', 'Operation not found.');
  const { rows: attempts } = await client.query(`
    SELECT a.attempt_no, a.model, a.provider, a.started_at, a.finished_at, a.outcome
    FROM prism_provider_attempts a JOIN prism_operations o ON o.id = a.operation_id
    WHERE (o.id, o.tenant_id, o.principal_id) = ($1, $2, $3) AND o.deleted_at IS NULL ORDER BY a.attempt_no
  `, [id, owner.tenant_id, owner.principal_id]);
  return { ...operation, attempts };
}

export function dashboardRouter(pool: Pool | undefined, live: boolean, settings: DashboardSettings) {
  const router = Router();
  router.get('/config', (_request, response) => response.json({
    local_keys: settings.localKeys,
    supabase: settings.supabase ? { url: settings.supabase.url, publishable_key: settings.supabase.publishableKey } : null,
  }));

  async function read(
    request: Request,
    query: (client: PoolClient, owner: DashboardIdentity) => Promise<unknown>,
    admin = false,
  ) {
    if (!pool) throw new ApiError(503, 'unavailable', 'The dashboard database is temporarily unavailable.', true);
    const authorization = request.get('Authorization');
    const local = settings.localKeys && authorization?.startsWith('Bearer prism_');
    let session: Awaited<ReturnType<typeof verifySession>> | undefined;
    if (!local) {
      if (!settings.supabase || !authorization || !/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/.test(authorization) || authorization.length > 8192) {
        throw new ApiError(401, 'unauthorized', 'Sign in to view the dashboard.');
      }
      session = await verifySession(settings.supabase, authorization);
    }
    const outcome = await transaction(pool, async (client) => {
      const { rows: [linked] } = session ? await client.query<DashboardIdentity>(`
        SELECT p.tenant_id, p.id AS principal_id, p.dashboard_admin FROM prism_dashboard_identities d
        JOIN prism_principals p ON (p.tenant_id, p.id) = (d.tenant_id, d.principal_id)
        JOIN prism_tenants t ON t.id = p.tenant_id
        WHERE d.subject = $1 AND p.kind = 'user' AND p.disabled_at IS NULL AND t.disabled_at IS NULL
        FOR SHARE OF p, t
      `, [session.subject]) : { rows: [] };
      const owner = local ? await authenticate(client, authorization, ['read', 'usage']) : linked;
      if (!owner) throw new ApiError(403, 'dashboard_membership_required', 'This account has no Prism dashboard access.');
      if (admin) {
        if (!linked?.dashboard_admin) {
          throw new ApiError(403, 'tenant_admin_required', 'This view is available to tenant administrators.');
        }
        if (!session?.mfa) {
          throw new ApiError(403, 'mfa_required', 'Verify an authenticator to open the tenant dashboard.');
        }
      }
      const limit = await checkRecovery(client, owner, 'dashboard');
      return limit ?? await query(client, owner);
    });
    if (outcome instanceof ApiError) throw outcome;
    return outcome;
  }

  router.get('/overview', async (request, response) => {
    response.json(await read(request, (client, owner) => overview(client, owner, live, request)));
  });
  router.get('/health', async (request, response) => {
    response.json(await read(request, (client, owner) => tenantHealth(client, owner, live, request), true));
  });
  router.get('/admin/overview', async (request, response) => {
    response.json(await read(request, (client, owner) => tenantOverview(client, owner, request), true));
  });
  router.get('/operations/:operation_id', async (request, response) => {
    response.json(await read(request, (client, owner) => operationDetail(client, owner, request.params.operation_id)));
  });
  router.use(() => { throw new ApiError(404, 'not_found', 'Dashboard endpoint not found.'); });
  return router;
}
