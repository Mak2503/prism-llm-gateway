import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express, { type ErrorRequestHandler, type Request } from 'express';
import type { Pool } from 'pg';
import { checkRecovery } from './admission.js';
import { authenticate, uuid, uuidV4 } from './auth.js';
import { transaction } from './db.js';
import { dashboardRouter, type DashboardSettings } from './dashboard.js';
import { ApiError } from './errors.js';
import { type requestProtection, validateGeneration } from './generation.js';
import { cancel, deletedOperation, describe, findOperation, readResult, readUsage, submit } from './operations.js';
import { eventHandler } from './stream-events.js';
import { logEvent, observeGateway, safeCode } from './telemetry.js';

function retryAfter(nextAttempt: Date | null) {
  return String(nextAttempt ? Math.max(1, Math.ceil((nextAttempt.getTime() - Date.now()) / 1_000)) : 1);
}

export function createApp(pool?: Pool, protection?: ReturnType<typeof requestProtection>, live = false, dashboard: DashboardSettings = { localKeys: false }) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_request, response) => response.json({ status: 'ok' }));
  app.get('/ready', async (_request, response) => {
    if (pool && protection) {
      try {
        await pool.query(`
          SELECT t.occurred_at, d.subject, r.retry_at, h.event
          FROM prism_telemetry t CROSS JOIN prism_dashboard_identities d
          CROSS JOIN prism_generation_rejections r CROSS JOIN prism_dashboard_observations h LIMIT 0
        `);
        response.json({ status: 'ready' });
        return;
      } catch {
        // A failed connection or missing schema keeps the service unready.
      }
    }
    response.status(503).json({ status: 'unavailable' });
  });

  app.use(['/v1', '/dashboard/api'], (request, response, next) => {
    response.locals.requestId = randomUUID();
    const started = performance.now();
    response.once('finish', () => {
      logEvent('api.request_finished', {
        request_id: response.locals.requestId, operation_id: response.locals.operationId,
        method: request.method, route: request.route?.path, status: response.statusCode,
        duration_ms: Math.round(performance.now() - started),
      });
    });
    response.set({ 'Cache-Control': 'no-store', 'X-Request-Id': response.locals.requestId });
    next();
  });
  app.use('/dashboard/api', dashboardRouter(pool, live, dashboard));
  const webDirectory = fileURLToPath(new URL('../web/dist/', import.meta.url));
  app.get('/dashboard', (_request, response) => {
    const authOrigin = dashboard.supabase ? ` ${dashboard.supabase.url}` : '';
    response.set({
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'${authOrigin}; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
    });
    response.sendFile('index.html', { root: webDirectory });
  });
  app.use('/dashboard/assets', express.static(`${webDirectory}assets`, { immutable: true, maxAge: '1y', index: false }));
  if (!pool || !protection) {
    app.use('/v1', () => { throw new ApiError(503, 'unavailable', 'The gateway database is not configured.', true); });
  } else {
    const database = pool;
    const json = express.json({ limit: '64kb', inflate: false });

    app.post('/v1/generations', (request, _response, next) => {
      const mediaType = request.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/json') throw new ApiError(415, 'unsupported_media_type', 'Use application/json.');
      next();
    }, json, async (request, response) => {
      const operation = await transaction(pool, async (client) => {
        const owner = await authenticate(client, request.get('authorization'), 'generate');
        response.locals.generationOwner = owner;
        const key = request.get('idempotency-key');
        if (!key || !uuidV4.test(key)) throw new ApiError(400, 'invalid_request', 'A UUIDv4 Idempotency-Key is required.');
        return submit(client, owner, key.toLowerCase(), validateGeneration(request.body), protection, live, response.locals.requestId);
      });
      response.locals.operationId = operation.id;
      const body = describe(operation);
      if (!operation.terminal_at) response.set({ Location: body.links.self, 'Retry-After': retryAfter(operation.next_attempt_at) });
      response.status(operation.terminal_at ? 200 : 202).json(body);
    });

    const operationHandler = (action: 'status' | 'result' | 'cancel') => {
      return async (request: Request<{ operation_id: string }>, response: express.Response) => {
        const isCancel = action === 'cancel';
        const scope = isCancel ? 'cancel' : 'read';
        const outcome = await transaction(database, async (client) => {
          const owner = await authenticate(client, request.get('authorization'), scope);
          const limited = await checkRecovery(client, owner, scope);
          if (limited) return limited;
          const id = request.params.operation_id;
          const operation = uuid.test(id) ? await findOperation(client, owner, id, isCancel) : undefined;
          if (!operation) return new ApiError(404, 'not_found', 'Operation not found.');
          response.locals.operationId = operation.id;
          if (operation.deleted_at) return deletedOperation(operation.id);
          if (isCancel) return { status: 200, body: describe(await cancel(client, operation, protection)) };
          if (action === 'status') return { status: 200, body: describe(operation) };
          try {
            return { status: operation.terminal_at ? 200 : 202, body: await readResult(client, operation, protection), nextAttempt: operation.next_attempt_at };
          } catch (error) {
            if (error instanceof ApiError) return error;
            throw error;
          }
        });
        if (outcome instanceof ApiError) throw outcome;
        if (outcome.status === 202) response.set({
          Location: `/v1/operations/${request.params.operation_id}`, 'Retry-After': retryAfter(outcome.nextAttempt ?? null),
        });
        response.status(outcome.status).json(outcome.body);
      };
    };

    app.get('/v1/operations/:operation_id', operationHandler('status'));
    app.get('/v1/operations/:operation_id/result', operationHandler('result'));
    app.get('/v1/operations/:operation_id/events', eventHandler(database, protection));
    app.post('/v1/operations/:operation_id/cancel', operationHandler('cancel'));
    app.get('/v1/usage', async (request, response) => {
      const outcome = await transaction(pool, async (client) => {
        const owner = await authenticate(client, request.get('authorization'), 'usage');
        const limited = await checkRecovery(client, owner, 'usage');
        return limited ?? await readUsage(client, owner);
      });
      if (outcome instanceof ApiError) throw outcome;
      response.json(outcome);
    });
  }

  app.use('/v1', () => { throw new ApiError(404, 'not_found', 'Endpoint not found.'); });
  const handleError: ErrorRequestHandler = async (error: unknown, request, response, _next) => {
    const type = (error as { type?: string } | null)?.type;
    let detail: ApiError;
    if (error instanceof ApiError) detail = error;
    else if (type === 'entity.too.large') detail = new ApiError(413, 'payload_too_large', 'Maximum request size is 64 KiB.');
    else if (type === 'entity.parse.failed') detail = new ApiError(400, 'invalid_request', 'The request contains invalid JSON.');
    else if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
      detail = new ApiError(415, 'unsupported_media_type', 'Use uncompressed UTF-8 JSON.');
    } else {
      logEvent('gateway.request_failed', {
        request_id: response.locals.requestId, operation_id: response.locals.operationId,
        code: safeCode(error), failure_source: 'gateway',
      }, 'error');
      detail = new ApiError(503, 'unavailable', 'The gateway is temporarily unavailable.', true);
    }
    if (detail.operationId) response.locals.operationId = detail.operationId;
    if (detail.status === 429 && pool) await observeGateway(pool, 'api.limited', {
      request_id: response.locals.requestId, operation_id: detail.operationId,
      route: request.route?.path, code: detail.code, retry_after: detail.retryAfter,
    }, response.locals.generationOwner);
    if (detail.retryAfter) response.set('Retry-After', String(detail.retryAfter));
    response.status(detail.status).json({
      error: { code: detail.code, message: detail.message, retryable: detail.retryable },
      request_id: response.locals.requestId,
      ...(detail.operationId ? { operation_id: detail.operationId } : {}),
    });
  };
  app.use(handleError);
  return app;
}
