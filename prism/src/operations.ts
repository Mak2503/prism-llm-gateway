import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { checkAdmission, lockAdmission } from './admission.js';
import type { Identity } from './auth.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { prepareGeneration, type requestProtection, type validateGeneration } from './generation.js';
import { fixture } from './models.js';
import type { EmbeddingAdapter, GenerationAdapter } from './openrouter.js';
import { routePrompt } from './routing.js';

type Protection = ReturnType<typeof requestProtection>;
type Operation = Identity & {
  id: string;
  status: 'accepted' | 'succeeded' | 'canceled' | 'failed';
  model: string;
  provider: string;
  deadline_at: Date;
  dedup_expires_at: Date;
  terminal_at: Date | null;
  provider_started_at: Date | null;
  input_tokens: number;
  reserved_tokens: number;
  auto_route: boolean;
  routing_source: string | null;
};

type Usage = { input_tokens: number; output_tokens: number; estimated: boolean };
type Result = { content: string; finish_reason: string; error_code: string | null } & Usage;

const hour = 3_600_000;
const resultRetention = 24 * hour;

function expiresAt(operation: Operation) {
  return operation.terminal_at ? new Date(operation.terminal_at.getTime() + resultRetention) : null;
}

export function describe(operation: Operation) {
  const path = `/v1/operations/${operation.id}`;
  return {
    id: operation.id,
    status: operation.status,
    deadline_at: operation.deadline_at,
    dedup_expires_at: operation.dedup_expires_at,
    result_expires_at: expiresAt(operation),
    events_expires_at: null,
    links: { self: path, result: `${path}/result`, cancel: `${path}/cancel` },
  };
}

export async function submit(
  client: PoolClient, identity: Identity, key: string, generation: ReturnType<typeof validateGeneration>, protection: Protection,
  live: boolean,
) {
  await lockAdmission(client);
  const { rows: [{ now }] } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  const fingerprint = protection.fingerprint(identity, generation);
  const { rows: [previous] } = await client.query<Operation & { fingerprint: Buffer }>(`
    SELECT o.*, c.fingerprint FROM prism_idempotency_claims c JOIN prism_operations o ON o.id = c.operation_id
    WHERE (c.tenant_id, c.principal_id, c.idempotency_key) = ($1, $2, $3)
  `, [identity.tenant_id, identity.principal_id, key]);

  if (previous && (!previous.terminal_at || previous.dedup_expires_at > now)) {
    if (!previous.fingerprint.equals(fingerprint)) {
      throw new ApiError(409, 'idempotency_conflict', 'The key was used for a different request.', false, undefined, previous.id);
    }
    ensureResultRetained(previous, now);
    return previous;
  }

  const request = prepareGeneration(generation, live);
  await checkAdmission(client, identity, request.reservedTokens, now, request.route);
  if (previous) {
    await client.query('DELETE FROM prism_idempotency_claims WHERE operation_id = $1', [previous.id]);
  }
  const id = randomUUID();
  const { rows: [operation] } = await client.query<Operation>(`
    INSERT INTO prism_operations (
      id, tenant_id, principal_id, model, provider,
      reserved_tokens, input_tokens, accepted_at, deadline_at, dedup_expires_at, auto_route, status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'accepted') RETURNING *
  `, [id, identity.tenant_id, identity.principal_id, request.route.model, request.route.provider,
    request.reservedTokens, request.inputTokens, now, new Date(now.getTime() + 60_000), new Date(now.getTime() + 7 * 24 * hour),
    request.route.provider === 'openrouter' && generation.model === undefined]);
  await client.query(`
    INSERT INTO prism_idempotency_claims (tenant_id, principal_id, idempotency_key, operation_id, fingerprint)
    VALUES ($1, $2, $3, $4, $5)
  `, [identity.tenant_id, identity.principal_id, key, id, fingerprint]);
  await client.query('INSERT INTO prism_outbox VALUES ($1, $2)', [id, protection.encrypt(id, request.snapshot)]);
  return operation;
}

export async function findOperation(client: PoolClient, identity: Identity, id: string, lock = false) {
  const { rows: [operation] } = await client.query<Operation>(`
    SELECT * FROM prism_operations WHERE (id, tenant_id, principal_id) = ($1, $2, $3)
    ${lock ? 'FOR UPDATE' : ''}
  `, [id, identity.tenant_id, identity.principal_id]);
  return operation;
}

function ensureResultRetained(operation: Operation, now: Date) {
  const expiry = expiresAt(operation);
  if (expiry && expiry <= now) {
    throw new ApiError(410, 'result_expired', 'The retained result has expired.', false, undefined, operation.id);
  }
}

export async function readResult(client: PoolClient, operation: Operation) {
  if (!operation.terminal_at) return describe(operation);
  const { rows: [result] } = await client.query<Result>(`
    SELECT r.content, r.finish_reason, r.error_code, u.input_tokens, u.output_tokens, u.estimated
    FROM prism_results r JOIN prism_usage u USING (operation_id)
    WHERE r.operation_id = $1 AND clock_timestamp() < $2
  `, [operation.id, expiresAt(operation)]);
  if (!result) throw new ApiError(410, 'result_expired', 'The retained result has expired.', false, undefined, operation.id);
  const { content, finish_reason, error_code, ...usage } = result;
  return {
    operation_id: operation.id,
    status: operation.status,
    model: operation.status === 'succeeded' ? { id: operation.model, provider: operation.provider } : null,
    ...(operation.routing_source ? { routing: { source: operation.routing_source } } : {}),
    content,
    finish_reason,
    usage,
    error: error_code ? { code: error_code, message: 'The generation could not complete.', retryable: false } : null,
  };
}

async function finish(client: PoolClient, operation: Operation, status: 'succeeded' | 'canceled' | 'failed', result: Result) {
  const { rows: [completed] } = await client.query<Operation>(`
    UPDATE prism_operations SET status = $2, terminal_at = clock_timestamp() WHERE id = $1 AND terminal_at IS NULL
    RETURNING *
  `, [operation.id, status]);
  if (!completed) throw new Error('Expected a pending operation while writing its outcome.');
  await client.query('INSERT INTO prism_usage VALUES ($1, $2, $3, $4)', [operation.id, result.input_tokens, result.output_tokens, result.estimated]);
  await client.query('INSERT INTO prism_results VALUES ($1, $2, $3, $4)', [operation.id, result.content, result.finish_reason, result.error_code]);
  await client.query('DELETE FROM prism_outbox WHERE operation_id = $1', [operation.id]);
  return completed;
}

const noUsage = { input_tokens: 0, output_tokens: 0, estimated: false };

function reservedUsage(operation: Operation): Usage {
  return {
    input_tokens: operation.input_tokens,
    output_tokens: operation.reserved_tokens - operation.input_tokens,
    estimated: true,
  };
}

function failure(error_code: string, usage: Usage = noUsage): Result {
  return { ...usage, content: '', finish_reason: 'error', error_code };
}

export async function cancel(client: PoolClient, operation: Operation) {
  if (operation.terminal_at) return operation;
  const usage = operation.provider_started_at ? reservedUsage(operation) : noUsage;
  return finish(client, operation, 'canceled', { ...usage, error_code: null, content: '', finish_reason: 'canceled' });
}

export async function processNext(pool: Pool, protection: Protection, openRouter?: GenerationAdapter, embed?: EmbeddingAdapter) {
  const work = await transaction(pool, async (client) => {
    const { rows: [operation] } = await client.query<Operation & { request_snapshot: Buffer; expired: boolean }>(`
      SELECT o.*, b.request_snapshot, clock_timestamp() >= o.deadline_at AS expired
      FROM prism_outbox b JOIN prism_operations o ON o.id = b.operation_id
      WHERE o.terminal_at IS NULL AND (
        (o.provider_started_at IS NULL AND o.routing_started_at IS NULL) OR o.deadline_at <= clock_timestamp()
      )
      ORDER BY o.accepted_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
    `);
    if (!operation) return false;
    if (operation.expired) {
      const result = operation.provider_started_at
        ? failure('provider_outcome_unknown', reservedUsage(operation))
        : failure('deadline_exceeded');
      await finish(client, operation, 'failed', result);
      return true;
    }

    const input = protection.decrypt(operation.id, operation.request_snapshot);
    if (operation.provider !== fixture.provider) {
      if (operation.provider !== 'openrouter' || !openRouter) {
        await finish(client, operation, 'failed', failure('provider_unavailable'));
        return true;
      }
      // Commit intent before starting external work. Expired claims settle without redispatch.
      if (operation.auto_route) {
        await client.query('UPDATE prism_operations SET routing_started_at = clock_timestamp() WHERE id = $1', [operation.id]);
      } else {
        await client.query('UPDATE prism_operations SET provider_started_at = clock_timestamp() WHERE id = $1', [operation.id]);
      }
      return { operation, input, generate: openRouter };
    }

    const fixtureText = 'Prism fixture response.';
    const content = fixtureText.slice(0, input.max_output_tokens);
    await finish(client, operation, 'succeeded', {
      input_tokens: operation.input_tokens, output_tokens: Buffer.byteLength(content), estimated: true,
      content, finish_reason: content === fixtureText ? 'stop' : 'length', error_code: null,
    });
    return true;
  });
  if (typeof work === 'boolean') return work;

  const { operation, input, generate } = work;
  if (operation.auto_route) {
    const routingBudget = operation.deadline_at.getTime() - Date.now() > 10_000;
    const decision = await routePrompt(pool, operation, input, protection, generate, routingBudget ? embed : undefined);
    const model = await transaction(pool, async (client) => {
      await lockAdmission(client);
      const { rows: [pending] } = await client.query<Operation & { now: Date }>(`
        SELECT *, clock_timestamp() AS now FROM prism_operations
        WHERE id = $1 AND terminal_at IS NULL FOR UPDATE
      `, [operation.id]);
      if (!pending) return;
      if (pending.now >= pending.deadline_at) {
        await finish(client, pending, 'failed', failure('deadline_exceeded'));
        return;
      }

      let selected: string = decision.model;
      let source: string = decision.source;
      if (selected !== pending.model) {
        try {
          await checkAdmission(client, pending, pending.reserved_tokens, pending.now, { model: selected, provider: pending.provider }, true);
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 429)) throw error;
          selected = pending.model;
          source = 'model_limit_fallback';
        }
      }
      await client.query(`
        UPDATE prism_operations SET model = $2, routing_source = $3, provider_started_at = clock_timestamp() WHERE id = $1
      `, [operation.id, selected, source]);
      return selected;
    });
    if (!model) return true;
    input.model = model;
  }

  const remaining = operation.deadline_at.getTime() - Date.now();
  const outcome = remaining > 0 ? await generate(input, Math.min(remaining, 15_000)) : undefined;

  await transaction(pool, async (client) => {
    const { rows: [pending] } = await client.query<Operation & { expired: boolean }>(`
      SELECT *, clock_timestamp() >= deadline_at AS expired FROM prism_operations
      WHERE id = $1 AND terminal_at IS NULL FOR UPDATE
    `, [operation.id]);
    if (!pending) return;

    if (!outcome) {
      await finish(client, pending, 'failed', failure('deadline_exceeded'));
    } else if ('error_code' in outcome) {
      const usage = outcome.usage ?? (outcome.possiblyBillable ? reservedUsage(pending) : noUsage);
      await finish(client, pending, 'failed', failure(outcome.error_code, usage));
    } else {
      const usage = outcome.usage ?? reservedUsage(pending);
      if (pending.expired) {
        await finish(client, pending, 'failed', failure('deadline_exceeded', usage));
      } else {
        const { content, finish_reason } = outcome;
        await finish(client, pending, 'succeeded', { ...usage, content, finish_reason, error_code: null });
      }
    }
  });
  return true;
}

export async function readUsage(client: PoolClient, owner: Identity) {
  const { rows: [usage] } = await client.query(`
    SELECT count(o.id)::int AS accepted_operations,
      count(u.operation_id)::int AS settled_operations,
      coalesce(sum(u.input_tokens), 0)::int AS input_tokens,
      coalesce(sum(u.output_tokens), 0)::int AS output_tokens,
      coalesce(bool_or(u.estimated), false) AS estimated,
      coalesce(sum(o.reserved_tokens) FILTER (WHERE o.terminal_at IS NULL), 0)::int AS reserved_tokens,
      (now() AT TIME ZONE 'UTC')::date::text AS utc_date
    FROM prism_operations o LEFT JOIN prism_usage u ON u.operation_id = o.id
    WHERE (o.tenant_id, o.principal_id) = ($1, $2)
      AND o.accepted_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
  `, [owner.tenant_id, owner.principal_id]);
  return usage;
}

export async function expireRetainedData(pool: Pool) {
  await pool.query(`
    DELETE FROM prism_results r USING prism_operations o
    WHERE r.operation_id = o.id AND o.terminal_at + interval '24 hours' <= clock_timestamp()
  `);
  await pool.query(`
    DELETE FROM prism_idempotency_claims c USING prism_operations o
    WHERE c.operation_id = o.id AND o.terminal_at IS NOT NULL AND o.dedup_expires_at <= clock_timestamp()
  `);
  await pool.query('DELETE FROM prism_routing_cache WHERE expires_at <= clock_timestamp()');
}
