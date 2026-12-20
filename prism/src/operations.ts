import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { checkAdmission, lockAdmission } from './admission.js';
import type { Identity } from './auth.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { appendEvents, eventRetention, maxDeltaEvents, maxOutputBytes, textEvents, validOutput, type StoredEvent } from './events.js';
import { prepareGeneration, type requestProtection, type validateGeneration } from './generation.js';
import { fixture } from './models.js';
import { checkModeration, containsSensitiveData, tail, type ModerationError, type ModerationPolicy, type Moderator } from './moderation.js';
import type { EmbeddingAdapter, GenerationAdapter, StreamAdapter } from './openrouter.js';
import { queueUsageReconciliation } from './reconciliation.js';
import { routePrompt } from './routing.js';
import { failureSource, recordEvent } from './telemetry.js';

type Protection = ReturnType<typeof requestProtection>;
type Operation = Identity & {
  id: string;
  status: 'accepted' | 'succeeded' | 'canceled' | 'failed' | 'indeterminate';
  accepted_at: Date;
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
  routing_started_at: Date | null;
  next_attempt_at: Date | null;
  attempt_count: number;
  event_count: number;
  moderated_policy: ModerationPolicy | null;
  deleted_at: Date | null;
};

type Usage = { input_tokens: number; output_tokens: number; estimated: boolean };
type Result = { content: string; finish_reason: string; error_code: string | null } & Usage;

const hour = 3_600_000;
const resultRetention = 24 * hour;
const maxProviderAttempts = 2;
const maxProviderTimeout = 15_000;

function expiresAt(operation: Operation) {
  return operation.terminal_at ? new Date(operation.terminal_at.getTime() + resultRetention) : null;
}

export function describe(operation: Operation) {
  const path = `/v1/operations/${operation.id}`;
  return {
    id: operation.id,
    status: !operation.terminal_at && operation.next_attempt_at ? 'retry_wait' : operation.status,
    ...(operation.next_attempt_at ? { next_attempt_at: operation.next_attempt_at } : {}),
    deadline_at: operation.deadline_at,
    dedup_expires_at: operation.dedup_expires_at,
    result_expires_at: expiresAt(operation),
    events_expires_at: operation.terminal_at && operation.event_count ? new Date(operation.terminal_at.getTime() + eventRetention) : null,
    links: { self: path, result: `${path}/result`, cancel: `${path}/cancel`, events: `${path}/events` },
  };
}

export async function submit(
  client: PoolClient, identity: Identity, key: string, generation: ReturnType<typeof validateGeneration>, protection: Protection,
  live: boolean, requestId?: string,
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
    await recordEvent(client, 'operation.replayed', { request_id: requestId, operation_id: previous.id, status: previous.status });
    return previous;
  }

  const keyHash = createHash('sha256').update(key.toLowerCase()).digest();
  const { rows: [deleted] } = await client.query<{ operation_id: string }>(`
    SELECT operation_id FROM prism_deleted_operations WHERE (tenant_id, principal_id, idempotency_key_hash) = ($1, $2, $3)
    ORDER BY deleted_at DESC, operation_id LIMIT 1
  `, [identity.tenant_id, identity.principal_id, keyHash]);
  if (deleted) throw deletedOperation(deleted.operation_id);

  const request = prepareGeneration(generation, live);
  await checkAdmission(client, identity, request.reservedTokens, now, request.route);
  if (previous) {
    await client.query('DELETE FROM prism_idempotency_claims WHERE operation_id = $1', [previous.id]);
  }
  const id = randomUUID();
  const { rows: [operation] } = await client.query<Operation>(`
    INSERT INTO prism_operations (
      id, tenant_id, principal_id, model, provider,
      reserved_tokens, input_tokens, accepted_at, deadline_at, dedup_expires_at, auto_route, idempotency_key_hash, status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'accepted') RETURNING *
  `, [id, identity.tenant_id, identity.principal_id, request.route.model, request.route.provider,
    request.reservedTokens, request.inputTokens, now, new Date(now.getTime() + 60_000), new Date(now.getTime() + 7 * 24 * hour),
    request.route.provider === 'openrouter' && generation.model === undefined, keyHash]);
  await client.query(`
    INSERT INTO prism_idempotency_claims (tenant_id, principal_id, idempotency_key, operation_id, fingerprint)
    VALUES ($1, $2, $3, $4, $5)
  `, [identity.tenant_id, identity.principal_id, key, id, fingerprint]);
  await client.query('INSERT INTO prism_outbox VALUES ($1, $2)', [id, protection.encrypt(id, request.snapshot)]);
  await recordEvent(client, 'operation.accepted', { request_id: requestId, operation_id: id, provider: operation.provider });
  return operation;
}

export async function findOperation(client: PoolClient, identity: Identity, id: string, lock = false) {
  const { rows: [operation] } = await client.query<Operation>(`
    SELECT * FROM prism_operations WHERE (id, tenant_id, principal_id) = ($1, $2, $3)
    ${lock ? 'FOR UPDATE' : ''}
  `, [id, identity.tenant_id, identity.principal_id]);
  if (!operation) {
    const { rowCount } = await client.query(`
      SELECT 1 FROM prism_deleted_operations WHERE (operation_id, tenant_id, principal_id) = ($1, $2, $3)
    `, [id, identity.tenant_id, identity.principal_id]);
    if (rowCount) throw deletedOperation(id);
  }
  return operation;
}

export function deletedOperation(id: string) {
  return new ApiError(410, 'operation_deleted', 'This operation was deleted.', false, undefined, id);
}

function ensureResultRetained(operation: Operation, now: Date) {
  const expiry = expiresAt(operation);
  if (expiry && expiry <= now) {
    throw new ApiError(410, 'result_expired', 'The retained result has expired.', false, undefined, operation.id);
  }
}

export async function readResult(client: PoolClient, operation: Operation, protection: Protection) {
  if (!operation.terminal_at) return describe(operation);
  const { rows: [result] } = await client.query<Omit<Result, 'content'> & { content_ciphertext: Buffer }>(`
    SELECT r.content_ciphertext, r.finish_reason, r.error_code, u.input_tokens, u.output_tokens, u.estimated
    FROM prism_results r JOIN prism_usage u USING (operation_id)
    WHERE r.operation_id = $1 AND clock_timestamp() < $2
  `, [operation.id, expiresAt(operation)]);
  if (!result) throw new ApiError(410, 'result_expired', 'The retained result has expired.', false, undefined, operation.id);
  const { finish_reason, usage, error, ...metadata } = terminalEvent(operation, result);
  const content = protection.decryptResult(operation.id, result.content_ciphertext);
  return { ...metadata, content, finish_reason, usage, error };
}

function terminalEvent(operation: Operation, result: Omit<Result, 'content'>) {
  const { finish_reason, error_code, input_tokens, output_tokens, estimated } = result;
  return {
    operation_id: operation.id,
    status: operation.status,
    model: operation.status === 'succeeded' ? { id: operation.model, provider: operation.provider } : null,
    ...(operation.routing_source ? { routing: { source: operation.routing_source } } : {}),
    finish_reason,
    usage: { input_tokens, output_tokens, estimated },
    error: error_code ? { code: error_code, message: 'The generation could not complete.', retryable: false } : null,
  };
}

async function finish(client: PoolClient, protection: Protection, operation: Operation, status: Exclude<Operation['status'], 'accepted'>, result: Result) {
  const { rows: [completed] } = await client.query<Operation>(`
    UPDATE prism_operations SET status = $2, terminal_at = clock_timestamp(),
      next_attempt_at = NULL, routing_lease_id = NULL, routing_lease_until = NULL
    WHERE id = $1 AND terminal_at IS NULL
    RETURNING *
  `, [operation.id, status]);
  if (!completed) throw new Error('Expected a pending operation while writing its outcome.');
  if (completed.event_count) {
    const { rows } = await client.query<StoredEvent>(`
      SELECT sequence, kind, payload_ciphertext FROM prism_operation_events
      WHERE operation_id = $1 AND kind = 'delta' ORDER BY sequence
    `, [operation.id]);
    const content = rows.map(({ sequence, kind, payload_ciphertext }) => {
      const payload = protection.decryptEvent(operation.id, sequence, kind, payload_ciphertext) as { text: string };
      return payload.text;
    }).join('');
    result = { ...result, content };
  }
  await client.query('INSERT INTO prism_usage VALUES ($1, $2, $3, $4)', [operation.id, result.input_tokens, result.output_tokens, result.estimated]);
  if (result.estimated && operation.provider === 'openrouter') await queueUsageReconciliation(client, operation.id);
  await client.query(`
    INSERT INTO prism_results (operation_id, content_ciphertext, finish_reason, error_code) VALUES ($1, $2, $3, $4)
  `, [operation.id, protection.encryptResult(operation.id, result.content), result.finish_reason, result.error_code]);
  const events = completed.event_count ? [] : textEvents(result.content);
  if (events.length && completed.terminal_at) await recordEvent(client, 'operation.first_output', {
    operation_id: operation.id, duration_ms: Math.max(0, completed.terminal_at.getTime() - operation.accepted_at.getTime()),
  });
  events.push({ kind: 'terminal', payload: terminalEvent(completed, result) });
  await appendEvents(client, operation.id, events, protection);
  completed.event_count += events.length;
  await client.query('DELETE FROM prism_outbox WHERE operation_id = $1', [operation.id]);
  await recordEvent(client, 'operation.finished', {
    operation_id: operation.id, attempt_no: operation.attempt_count || undefined, status, model: operation.model,
    provider: operation.provider, code: result.error_code ?? undefined,
    failure_source: result.error_code ? failureSource(result.error_code) : undefined,
    input_tokens: result.input_tokens, output_tokens: result.output_tokens, estimated: result.estimated,
  });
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

async function beginAttempt(client: PoolClient, operation: Operation, model = operation.model, source = operation.routing_source) {
  const { rows: [{ attempt_count }] } = await client.query<{ attempt_count: number }>(`
    UPDATE prism_operations SET model = $2, routing_source = $3, provider_started_at = clock_timestamp(),
      attempt_count = attempt_count + 1, next_attempt_at = NULL, routing_lease_id = NULL, routing_lease_until = NULL
    WHERE id = $1 RETURNING attempt_count
  `, [operation.id, model, source]);
  await client.query(`
    INSERT INTO prism_provider_attempts (operation_id, attempt_no, model, provider)
    VALUES ($1, $2, $3, $4)
  `, [operation.id, attempt_count, model, operation.provider]);
  await recordEvent(client, 'provider.attempt_started', {
    operation_id: operation.id, attempt_no: attempt_count, model, provider: operation.provider, routing_source: source ?? 'pinned',
  });
  return { model, number: attempt_count };
}

async function completeAttempt(client: PoolClient, operation: Operation, outcome: string, providerRequestId?: string) {
  const { rows: [attempt] } = await client.query<{ duration_ms: number }>(`
    UPDATE prism_provider_attempts SET finished_at = clock_timestamp(), outcome = $3,
      provider_request_id = coalesce($4, provider_request_id)
    WHERE operation_id = $1 AND attempt_no = $2 AND finished_at IS NULL
    RETURNING greatest(0, round(extract(epoch FROM (finished_at - started_at)) * 1000))::float8 AS duration_ms
  `, [operation.id, operation.attempt_count, outcome, providerRequestId ?? null]);
  if (attempt) await recordEvent(client, 'provider.attempt_finished', {
    operation_id: operation.id, attempt_no: operation.attempt_count, provider: operation.provider, model: operation.model,
    status: outcome, duration_ms: attempt.duration_ms,
    failure_source: outcome === 'succeeded' || outcome === 'canceled_while_in_flight' ? undefined : failureSource(outcome),
  });
}

export async function cancel(client: PoolClient, operation: Operation, protection: Protection) {
  if (operation.terminal_at) return operation;
  const usage = operation.provider_started_at ? reservedUsage(operation) : noUsage;
  if (operation.provider_started_at) await completeAttempt(client, operation, 'canceled_while_in_flight');
  return finish(client, protection, operation, 'canceled', { ...usage, error_code: null, content: '', finish_reason: 'canceled' });
}

async function streamGeneration(
  pool: Pool, protection: Protection, operationId: string, attempt: number, input: ReturnType<Protection['decrypt']>, timeout: number, stream: StreamAdapter,
  guard: { moderate: Moderator; policy: ModerationPolicy; deadline: Date } | undefined,
) {
  const controller = new AbortController();
  let providerIdSaved = false;
  let writtenBytes = 0;
  let databaseFailed = false;
  const monitor = (async () => {
    try {
      while (!controller.signal.aborted) {
        await setTimeout(250, undefined, { signal: controller.signal });
        const { rowCount } = await pool.query(`
          SELECT 1 FROM prism_operations WHERE id = $1 AND attempt_count = $2 AND terminal_at IS NULL
        `, [operationId, attempt]);
        if (!rowCount) controller.abort();
      }
    } catch {
      if (!controller.signal.aborted) databaseFailed = true;
      controller.abort();
    }
  })();
  try {
    async function persist(text: string, providerRequestId?: string) {
      const bytes = Buffer.byteLength(text);
      if (!validOutput(text) || writtenBytes + bytes > maxOutputBytes) return false;
      const events = textEvents(text);
      const saved = await transaction(pool, async (client) => {
        const { rows: [pending] } = await client.query<{ event_count: number; first_output_ms: number }>(`
          SELECT event_count, greatest(0, round(extract(epoch FROM (clock_timestamp() - accepted_at)) * 1000))::float8 AS first_output_ms
          FROM prism_operations WHERE id = $1 AND attempt_count = $2 AND terminal_at IS NULL
            AND deadline_at > clock_timestamp() FOR UPDATE
        `, [operationId, attempt]);
        if (!pending || pending.event_count + events.length > maxDeltaEvents) return false;
        if (providerRequestId && !providerIdSaved) {
          await client.query(`
            UPDATE prism_provider_attempts SET provider_request_id = $3
            WHERE operation_id = $1 AND attempt_no = $2 AND provider_request_id IS NULL
          `, [operationId, attempt, providerRequestId]);
        }
        await appendEvents(client, operationId, events, protection);
        if (!pending.event_count) await recordEvent(client, 'operation.first_output', {
          operation_id: operationId, attempt_no: attempt, duration_ms: pending.first_output_ms,
        });
        return true;
      }).catch(() => {
        databaseFailed = true;
        return false;
      });
      if (saved) {
        writtenBytes += bytes;
        if (providerRequestId) providerIdSaved = true;
      } else {
        controller.abort();
      }
      return saved;
    }

    function accountForDatabaseFailure(result: Awaited<ReturnType<StreamAdapter>>) {
      return databaseFailed ? {
        error_code: 'gateway_stream_interrupted', providerRequestId: result.providerRequestId,
        usage: result.usage, possiblyBillable: true,
      } : result;
    }

    if (!guard) return accountForDatabaseFailure(await stream(input, timeout, controller.signal, persist));
    const { moderate, policy, deadline } = guard;
    const windowLimit = 768;
    const lookahead = 128;
    let moderationError: ModerationError | undefined;
    let checks = 0;
    let checkedTail = '';
    let buffered = '';
    let receivedBytes = 0;

    async function release(text: string, providerRequestId?: string) {
      if (controller.signal.aborted) return false;
      if (++checks > 12) moderationError = 'moderation_unavailable';
      else moderationError = await checkModeration(moderate, policy, input, deadline, checkedTail + text);
      if (moderationError || controller.signal.aborted) {
        controller.abort();
        return false;
      }
      checkedTail = tail(checkedTail + text, 512);
      return persist(text, providerRequestId);
    }

    const result = await stream(input, timeout, controller.signal, async (text, providerRequestId) => {
      receivedBytes += Buffer.byteLength(text);
      if (receivedBytes > maxOutputBytes || !validOutput(text)) return false;
      buffered += text;
      // Look past the release boundary so a recognizable credential cannot be split across two windows.
      if (containsSensitiveData(policy, checkedTail + buffered)) {
        moderationError = 'policy_blocked';
        controller.abort();
        return false;
      }
      while (buffered.length >= windowLimit + lookahead) {
        const size = /[\uD800-\uDBFF]/.test(buffered[windowLimit - 1]) ? windowLimit - 1 : windowLimit;
        if (!await release(buffered.slice(0, size), providerRequestId)) return false;
        buffered = buffered.slice(size);
      }
      return true;
    });
    if ('content' in result && buffered && !moderationError && !controller.signal.aborted) {
      await release(buffered, result.providerRequestId);
    }
    if (moderationError) {
      return { error_code: moderationError, providerRequestId: result.providerRequestId, usage: result.usage, possiblyBillable: true };
    }
    return accountForDatabaseFailure('content' in result ? { ...result, content: '' } : result);
  } finally {
    controller.abort();
    await monitor;
  }
}

export async function processNext(
  pool: Pool, protection: Protection, openRouter?: GenerationAdapter, embed?: EmbeddingAdapter, stream?: StreamAdapter, moderate?: Moderator,
) {
  const work = await transaction(pool, async (client) => {
    const { rows: [operation] } = await client.query<Operation & {
      request_snapshot: Buffer; expired: boolean; moderation_policy: ModerationPolicy; queue_wait_ms: number;
    }>(`
      SELECT o.*, b.request_snapshot, t.moderation_policy, clock_timestamp() >= o.deadline_at AS expired,
        greatest(0, round(extract(epoch FROM (clock_timestamp() - o.accepted_at)) * 1000))::float8 AS queue_wait_ms
      FROM prism_outbox b JOIN prism_operations o ON o.id = b.operation_id
      JOIN prism_tenants t ON t.id = o.tenant_id
      WHERE o.terminal_at IS NULL AND (
        o.deadline_at <= clock_timestamp() OR (
          o.provider_started_at IS NULL
          AND (o.routing_lease_until IS NULL OR o.routing_lease_until <= clock_timestamp())
          AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= clock_timestamp())
        )
      )
      ORDER BY o.accepted_at, o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED
    `);
    if (!operation) return false;
    if (operation.expired) {
      if (operation.provider_started_at) {
        await completeAttempt(client, operation, 'provider_acceptance_unknown');
        await finish(client, protection, operation, 'indeterminate', failure('provider_acceptance_unknown', reservedUsage(operation)));
      } else {
        await finish(client, protection, operation, 'failed', failure('deadline_exceeded'));
      }
      return true;
    }

    if (!operation.routing_started_at && !operation.attempt_count) await recordEvent(client, 'operation.started', {
      operation_id: operation.id, provider: operation.provider, queue_wait_ms: operation.queue_wait_ms,
    });
    const input = protection.decrypt(operation.id, operation.request_snapshot);
    if (operation.provider !== fixture.provider) {
      if (operation.provider !== 'openrouter' || !openRouter) {
        await finish(client, protection, operation, 'failed', failure('provider_unavailable'));
        return true;
      }
      const needsModeration = moderate && operation.moderated_policy !== operation.moderation_policy;
      if (needsModeration || (operation.auto_route && !operation.routing_source)) {
        const routingLease = randomUUID();
        await client.query(`
          UPDATE prism_operations SET routing_started_at = clock_timestamp(), routing_lease_id = $2,
            routing_lease_until = least(deadline_at, clock_timestamp() + interval '25 seconds')
          WHERE id = $1
        `, [operation.id, routingLease]);
        return { operation, input, generate: openRouter, attempt: { model: operation.model, number: 0, routingLease } };
      }
      return { operation, input, generate: openRouter, attempt: { ...await beginAttempt(client, operation), routingLease: null } };
    }

    const fixtureText = 'Prism fixture response.';
    const content = fixtureText.slice(0, input.max_output_tokens);
    await finish(client, protection, operation, 'succeeded', {
      input_tokens: operation.input_tokens, output_tokens: Buffer.byteLength(content), estimated: true,
      content, finish_reason: content === fixtureText ? 'stop' : 'length', error_code: null,
    });
    return true;
  });
  if (typeof work === 'boolean') return work;

  const { operation, input, generate } = work;
  let { attempt } = work;
  if (attempt.routingLease) {
    if (moderate && operation.moderated_policy !== operation.moderation_policy) {
      const guardError = await checkModeration(moderate, operation.moderation_policy, input, operation.deadline_at);
      const approved = await transaction(pool, async (client) => {
        const { rows: [pending] } = await client.query<Operation>(`
          SELECT * FROM prism_operations WHERE id = $1 AND terminal_at IS NULL
            AND routing_lease_id = $2 AND routing_lease_until > clock_timestamp() FOR UPDATE
        `, [operation.id, attempt.routingLease]);
        if (!pending) return false;
        if (guardError) {
          await finish(client, protection, pending, 'failed', failure(guardError));
          return false;
        }
        await client.query('UPDATE prism_operations SET moderated_policy = $2 WHERE id = $1', [operation.id, operation.moderation_policy]);
        return true;
      });
      if (!approved) return true;
    }
    // A previous routing worker may have made auxiliary calls. Recover with local rules and fence its dispatch.
    const routingBudget = !operation.routing_started_at && operation.deadline_at.getTime() - Date.now() > 10_000;
    const routingStarted = performance.now();
    const routed = operation.auto_route && !operation.routing_source;
    const decision = routed
      ? await routePrompt(pool, operation, input, protection, generate, routingBudget ? embed : undefined)
      : { model: operation.model, source: operation.routing_source, cache: 'bypass' as const };
    const claimed = await transaction(pool, async (client) => {
      await lockAdmission(client);
      const { rows: [pending] } = await client.query<Operation & { now: Date }>(`
        SELECT *, clock_timestamp() AS now FROM prism_operations
        WHERE id = $1 AND terminal_at IS NULL AND routing_lease_id = $2 AND routing_lease_until > clock_timestamp()
        FOR UPDATE
      `, [operation.id, attempt.routingLease]);
      if (!pending) return;
      if (pending.now >= pending.deadline_at) {
        await finish(client, protection, pending, 'failed', failure('deadline_exceeded'));
        return;
      }

      let selected: string = decision.model;
      let source = decision.source;
      if (selected !== pending.model) {
        try {
          await checkAdmission(client, pending, pending.reserved_tokens, pending.now, { model: selected, provider: pending.provider }, true);
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 429)) throw error;
          selected = pending.model;
          source = 'model_limit_fallback';
        }
      }
      if (routed) await recordEvent(client, 'routing.selected', {
        operation_id: operation.id, model: selected, provider: pending.provider, routing_source: source ?? undefined,
        cache: source === 'model_limit_fallback' && decision.cache === 'hit' ? 'rejected' : decision.cache,
        duration_ms: Math.round(performance.now() - routingStarted),
      });
      return beginAttempt(client, pending, selected, source);
    });
    if (!claimed) return true;
    attempt = { ...claimed, routingLease: null };
  }

  input.model = attempt.model;
  const remaining = operation.deadline_at.getTime() - Date.now();
  const timeout = Math.min(remaining, moderate && stream ? 45_000 : maxProviderTimeout);
  const guard = moderate ? { moderate, policy: operation.moderation_policy, deadline: operation.deadline_at } : undefined;
  let outcome = timeout <= 0 ? undefined : stream
    ? await streamGeneration(pool, protection, operation.id, attempt.number, input, timeout, stream, guard)
    : await generate(input, timeout);
  if (moderate && !stream && outcome && 'content' in outcome && outcome.content &&
      validOutput(outcome.content) && Buffer.byteLength(outcome.content) <= maxOutputBytes) {
    const guardError = await checkModeration(moderate, operation.moderation_policy, input, operation.deadline_at, outcome.content);
    if (guardError) outcome = {
      error_code: guardError, providerRequestId: outcome.providerRequestId, usage: outcome.usage, possiblyBillable: true,
    };
  }

  const settle = async (client: PoolClient) => {
    const { rows: [pending] } = await client.query<Operation & { now: Date }>(`
      SELECT *, clock_timestamp() AS now FROM prism_operations
      WHERE id = $1 AND attempt_count = $2 AND provider_started_at IS NOT NULL FOR UPDATE
    `, [operation.id, attempt.number]);
    if (!pending) return;
    if (pending.terminal_at) {
      if (outcome?.providerRequestId) {
        await client.query(`
          UPDATE prism_provider_attempts SET provider_request_id = $3
          WHERE operation_id = $1 AND attempt_no = $2 AND provider_request_id IS NULL
        `, [operation.id, attempt.number, outcome.providerRequestId]);
        await queueUsageReconciliation(client, operation.id);
      }
      return;
    }

    if (!outcome) {
      await completeAttempt(client, pending, 'deadline_exceeded');
      await finish(client, protection, pending, 'failed', failure('deadline_exceeded'));
    } else if ('error_code' in outcome) {
      const uncertain = outcome.error_code === 'provider_outcome_unknown';
      const code = uncertain ? 'provider_acceptance_unknown' : outcome.error_code;
      await completeAttempt(client, pending, code, outcome.providerRequestId);
      if (code === 'provider_rate_limited' && !outcome.possiblyBillable && !pending.event_count &&
          outcome.retryAfterMs !== undefined && pending.attempt_count < maxProviderAttempts) {
        const backoff = 500 * 2 ** (pending.attempt_count - 1) + Math.floor(Math.random() * 250);
        const delay = Math.max(backoff, outcome.retryAfterMs);
        if (delay < pending.deadline_at.getTime() - pending.now.getTime()) {
          await client.query(`
            UPDATE prism_operations SET provider_started_at = NULL, next_attempt_at = $2 WHERE id = $1
          `, [operation.id, new Date(pending.now.getTime() + delay)]);
          await recordEvent(client, 'provider.retry_scheduled', {
            operation_id: operation.id, attempt_no: attempt.number, code, delay_ms: delay, provider: pending.provider,
          });
          return;
        }
      }
      const usage = outcome.usage ?? (outcome.possiblyBillable ? reservedUsage(pending) : noUsage);
      await finish(client, protection, pending, uncertain ? 'indeterminate' : 'failed', failure(code, usage));
    } else {
      await completeAttempt(client, pending, 'succeeded', outcome.providerRequestId);
      const usage = outcome.usage ?? reservedUsage(pending);
      if (pending.now >= pending.deadline_at) {
        await finish(client, protection, pending, 'failed', failure('deadline_exceeded', usage));
      } else if (!validOutput(outcome.content) || Buffer.byteLength(outcome.content) > maxOutputBytes) {
        await finish(client, protection, pending, 'failed', failure('invalid_provider_output', usage));
      } else {
        const { content, finish_reason } = outcome;
        await finish(client, protection, pending, 'succeeded', { ...usage, content, finish_reason, error_code: null });
      }
    }
  };
  for (const delay of [0, 250, 750]) {
    if (delay) await setTimeout(delay);
    try {
      await transaction(pool, settle);
      break;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const disconnected = error instanceof Error && error.message === 'Connection terminated unexpectedly';
      const transient = disconnected || (typeof code === 'string' && /^(08[A-Z0-9]{3}|40001|40P01|57P0[123]|ECONNRESET|ECONNREFUSED|ETIMEDOUT)$/.test(code));
      if (!transient || delay === 750) throw error;
    }
  }
  return true;
}

export async function readUsage(client: PoolClient, owner: Identity) {
  const { rows: [usage] } = await client.query(`
    SELECT count(o.id)::int AS accepted_operations,
      count(u.operation_id)::int AS settled_operations,
      coalesce(sum(u.input_tokens), 0)::float8 AS input_tokens,
      coalesce(sum(u.output_tokens), 0)::float8 AS output_tokens,
      coalesce(bool_or(u.estimated), false) AS estimated,
      coalesce(sum(o.reserved_tokens) FILTER (WHERE o.terminal_at IS NULL), 0)::int AS reserved_tokens,
      (now() AT TIME ZONE 'UTC')::date::text AS utc_date
    FROM prism_operations o LEFT JOIN prism_accounted_usage u ON u.operation_id = o.id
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
  await pool.query("DELETE FROM prism_telemetry WHERE occurred_at <= clock_timestamp() - interval '7 days'");
  await pool.query(`
    DELETE FROM prism_operation_events e USING prism_operations o
    WHERE e.operation_id = o.id AND o.terminal_at + interval '1 hour' <= clock_timestamp()
  `);
}
