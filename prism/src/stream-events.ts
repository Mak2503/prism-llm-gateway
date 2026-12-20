import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import type { Request, Response } from 'express';
import type { Pool } from 'pg';
import { checkRecovery } from './admission.js';
import { authenticate, uuid } from './auth.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { eventRetention, type StoredEvent } from './events.js';
import type { requestProtection } from './generation.js';
import { deletedOperation, findOperation } from './operations.js';
import { observeGateway } from './telemetry.js';

export function eventHandler(pool: Pool, protection: ReturnType<typeof requestProtection>) {
  let openStreams = 0;
  return async (request: Request<{ operation_id: string }>, response: Response) => {
    const id = request.params.operation_id;
    const authorization = request.get('Authorization');
    const initial = await transaction(pool, async (client) => {
      const owner = await authenticate(client, authorization, 'read');
      const limited = await checkRecovery(client, owner, 'stream');
      if (limited) return limited;
      const operation = uuid.test(id) ? await findOperation(client, owner, id) : undefined;
      return { owner, operation };
    });
    if (initial instanceof ApiError) throw initial;
    const { owner, operation } = initial;
    if (!operation) throw new ApiError(404, 'not_found', 'Operation not found.');
    response.locals.operationId = operation.id;
    if (operation.deleted_at) throw deletedOperation(operation.id);
    const lastEventId = request.get('Last-Event-ID') ?? '0';
    let cursor = Number(lastEventId);
    if (!/^\d{1,10}$/.test(lastEventId) || cursor > operation.event_count) {
      throw new ApiError(400, 'invalid_cursor', 'The event cursor is invalid or ahead of the stream.', false, undefined, id);
    }
    const replayExpiresAt = operation.terminal_at ? operation.terminal_at.getTime() + eventRetention : undefined;
    if (operation.terminal_at) {
      if (!operation.event_count || (replayExpiresAt && replayExpiresAt <= Date.now())) {
        throw new ApiError(410, 'replay_expired', 'The event replay is unavailable. Read the operation result.', false, undefined, id);
      }
      if (cursor === operation.event_count) {
        response.status(204).end();
        return;
      }
    }
    if (openStreams >= 10) throw new ApiError(429, 'stream_limit', 'All stream connections are in use.', true, 1);
    if (response.destroyed) return;

    openStreams++;
    const client = new AbortController();
    const close = () => client.abort();
    response.once('close', close);
    const deadline = Date.now() + 75_000;
    const signal = AbortSignal.any([client.signal, AbortSignal.timeout(75_000)]);
    let revalidateAt = Date.now() + 5_000;
    let heartbeatAt = Date.now() + 10_000;

    async function write(frame: string) {
      if (!response.write(frame)) {
        try {
          await once(response, 'drain', { signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]) });
        } catch {
          response.destroy();
        }
      }
    }

    try {
      if (cursor > 0) await observeGateway(pool, 'stream.reconnected', {
        request_id: response.locals.requestId, operation_id: operation.id,
      });
      response.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      await write(': connected\n\n');

      while (!signal.aborted) {
        if (replayExpiresAt && Date.now() >= replayExpiresAt) {
          throw new ApiError(410, 'replay_expired', 'The event replay expired. Read the operation result.', false, undefined, id);
        }
        if (Date.now() >= revalidateAt) {
          const { current, state } = await transaction(pool, async (db) => {
            const current = await authenticate(db, authorization, 'read');
            return { current, state: await findOperation(db, current, id) };
          });
          if (current.principal_id !== owner.principal_id || current.tenant_id !== owner.tenant_id) {
            throw new ApiError(403, 'forbidden', 'Stream access is no longer available.');
          }
          if (state?.deleted_at) throw deletedOperation(id);
          revalidateAt = Date.now() + 5_000;
        }
        const { rows } = await pool.query<StoredEvent>(`
          SELECT e.sequence, e.kind, e.payload_ciphertext FROM prism_operation_events e JOIN prism_operations o ON o.id = e.operation_id
          WHERE e.operation_id = $1 AND e.sequence > $2 AND o.deleted_at IS NULL
            AND (o.terminal_at IS NULL OR o.terminal_at + interval '1 hour' > clock_timestamp())
          ORDER BY e.sequence LIMIT 16
        `, [id, cursor]);
        for (const event of rows) {
          if (signal.aborted) break;
          if (event.sequence !== cursor + 1) throw new Error('Event sequence has a gap.');
          const payload = protection.decryptEvent(operation.id, event.sequence, event.kind, event.payload_ciphertext);
          await write(`id: ${event.sequence}\nevent: ${event.kind}\ndata: ${JSON.stringify(payload)}\n\n`);
          cursor = event.sequence;
          if (event.kind === 'terminal') return;
        }
        if (rows.length) {
          heartbeatAt = Date.now() + 10_000;
          continue;
        }
        if (Date.now() >= heartbeatAt) {
          await write(': heartbeat\n\n');
          heartbeatAt = Date.now() + 10_000;
        }
        await setTimeout(250, undefined, { signal });
      }
    } catch (error) {
      if (!response.destroyed && response.headersSent && !client.signal.aborted) {
        const detail = error instanceof ApiError ? error : new ApiError(503, 'stream_interrupted',
          Date.now() >= deadline ? 'Reconnect to continue reading events.' : 'The event stream was interrupted.', true);
        await write(`event: connection_error\ndata: ${JSON.stringify({
          error: { code: detail.code, message: detail.message, retryable: detail.retryable },
          request_id: response.locals.requestId, operation_id: id,
        })}\n\n`);
      } else if (!response.headersSent) {
        throw error;
      }
    } finally {
      openStreams--;
      response.off('close', close);
      if (response.headersSent && !response.destroyed) response.end();
    }
  };
}
