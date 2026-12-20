import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer as createTcpServer, type Socket } from 'node:net';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { connect } from '../src/db.js';
import { requestProtection } from '../src/generation.js';
import { moderationModel } from '../src/moderation.js';
import { fastModel, fixture } from '../src/models.js';

async function listen(server: ReturnType<typeof createTcpServer> | ReturnType<typeof createHttpServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function waitFor<T>(description: string, read: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(50);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

test('worker crashes and database connection loss preserve the operation and its accounting', { timeout: 60_000 }, async (t) => {
  const adminDatabase = process.env.PRISM_TEST_DATABASE_URL;
  assert.ok(adminDatabase);
  const schema = `prism_recovery_test_${randomBytes(8).toString('hex')}`;
  const adminPasswordFile = process.env.DATABASE_PASSWORD_FILE;
  const runtimeDatabase = process.env.PRISM_TEST_APP_DATABASE_URL;
  const runtimePasswordFile = runtimeDatabase ? process.env.PRISM_TEST_APP_DATABASE_PASSWORD_FILE : adminPasswordFile;
  const admin = connect({ url: adminDatabase, passwordFile: adminPasswordFile });
  const schemaUrl = new URL(adminDatabase);
  schemaUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const schemaAdmin = connect({ url: schemaUrl.href, passwordFile: adminPasswordFile });

  const dataKey = randomBytes(32).toString('hex');
  const cliEnv = { ...process.env, DATABASE_URL: schemaUrl.href, PRISM_DATA_KEY: dataKey, PRISM_DATA_KEY_FILE: '', PRISM_DELETION_JOURNAL_DIR: '' };
  delete process.env.PRISM_DATA_KEY_FILE;
  process.env.PRISM_DATA_KEY = dataKey;
  const protection = requestProtection();
  const ctl = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', ...args], {
    env: cliEnv, encoding: 'utf8',
  }));

  let holdModeration = true;
  let holdGeneration = false;
  let moderationCalls = 0;
  let generationCalls = 0;
  const provider = createHttpServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/api/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { model } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (model === moderationModel) {
        moderationCalls++;
        if (!holdModeration) response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          choices: [{ message: { content: 'safe' }, finish_reason: 'stop' }],
        }));
        return;
      }
      generationCalls++;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
      if (!holdGeneration) response.end([
        `data: ${JSON.stringify({ id: 'gen-recovery', choices: [{ delta: { content: 'Recovered text' }, finish_reason: 'stop' }] })}`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } })}`,
        'data: [DONE]',
      ].join('\n\n') + '\n\n');
    } catch {
      response.destroy();
    }
  });

  // Interrupt only the connections used by this test's API and worker. The Compose database stays up.
  const runtime = new URL(runtimeDatabase ?? adminDatabase);
  const upstream = { host: runtime.hostname, port: Number(runtime.port || '5432') };
  let databaseOnline = true;
  const relaySockets = new Set<Socket>();
  const relay = createTcpServer((incoming) => {
    if (!databaseOnline) {
      incoming.destroy();
      return;
    }
    const outgoing = createConnection(upstream);
    for (const [socket, other] of [[incoming, outgoing], [outgoing, incoming]]) {
      relaySockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => { relaySockets.delete(socket); other.destroy(); });
    }
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
  });

  const workers = new Set<ChildProcess>();
  const workerExits = new Map<ChildProcess, Promise<[number | null, NodeJS.Signals | null]>>();
  let app: ReturnType<typeof connect> | undefined;
  let api: ReturnType<ReturnType<typeof createApp>['listen']> | undefined;
  t.after(async () => {
    for (const worker of workers) worker.kill('SIGKILL');
    await Promise.allSettled(workerExits.values());
    api?.close();
    api?.closeAllConnections();
    provider.close();
    provider.closeAllConnections();
    for (const socket of relaySockets) socket.destroy();
    relay.close();
    await Promise.all([app?.end(), schemaAdmin.end()]);
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  });

  const providerPort = await listen(provider);
  runtime.hostname = '127.0.0.1';
  runtime.port = String(await listen(relay));
  runtime.searchParams.set('options', `-csearch_path=${schema}`);
  app = connect({ url: runtime.href, passwordFile: runtimePasswordFile });
  await admin.query(`CREATE SCHEMA ${schema}`);
  ctl('migrate');
  const tenant = ctl('create-tenant', 'Worker recovery test').tenant_id;
  function user(name: string) {
    const principal = ctl('create-principal', tenant, name, 'user').principal_id;
    return ctl('issue-key', tenant, principal, 'generate,read,usage').api_key as string;
  }
  const workerKey = user('Crash recovery');
  const outageKey = user('Connection recovery');
  const base = `http://127.0.0.1:${await listen(api = createHttpServer(createApp(app, protection, true)))}`;
  const request = (key: string, path: string, options: RequestInit = {}) => fetch(`${base}${path}`, {
    signal: AbortSignal.timeout(6_000), ...options, headers: { Authorization: `Bearer ${key}`, ...options.headers },
  });
  const submit = (key: string, idempotencyKey: string, model = fastModel) => request(key, '/v1/generations', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'A synthetic recovery request' }] }),
  });
  async function accept(key: string, idempotencyKey: string, model?: string) {
    const response = await submit(key, idempotencyKey, model);
    assert.equal(response.status, 202);
    return response.json();
  }
  async function resultFor(key: string, path: string) {
    return waitFor('a terminal result', async () => {
      const response = await request(key, path);
      if (response.status === 202) return;
      assert.equal(response.status, 200);
      return response.json();
    });
  }
  async function startWorker() {
    const env = {
      ...process.env, DATABASE_URL: runtime.href, DATABASE_PASSWORD_FILE: runtimePasswordFile ?? '', PRISM_DATA_KEY: dataKey,
      PRISM_DATA_KEY_FILE: '', PRISM_TEST_PROVIDER_ORIGIN: `http://127.0.0.1:${providerPort}`,
    };
    const worker = fork('test/recovery-worker.ts', [], { execArgv: ['--import', 'tsx'], env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    workers.add(worker);
    const exited = once(worker, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    workerExits.set(worker, exited);
    void exited.then(() => workers.delete(worker), () => workers.delete(worker));
    const [message] = await Promise.race([
      once(worker, 'message', { signal: AbortSignal.timeout(5_000) }),
      exited.then(() => { throw new Error('Recovery worker exited before startup.'); }),
    ]);
    assert.equal(message, 'started');
    return worker;
  }
  async function killWorker(worker: ChildProcess) {
    assert.equal(worker.kill('SIGKILL'), true);
    assert.deepEqual(await workerExits.get(worker), [null, 'SIGKILL']);
  }

  const queuedKey = randomUUID();
  const queued = await accept(workerKey, queuedKey);
  const first = await startWorker();
  await waitFor('input moderation to begin', async () => moderationCalls ? true : undefined);
  const { rows: [claimed] } = await schemaAdmin.query(`
    SELECT routing_lease_id IS NOT NULL AS claimed, attempt_count FROM prism_operations WHERE id = $1
  `, [queued.id]);
  assert.deepEqual(claimed, { claimed: true, attempt_count: 0 });
  assert.equal(generationCalls, 0);
  await killWorker(first);
  const pendingReplay = await submit(workerKey, queuedKey);
  assert.equal(pendingReplay.status, 202);
  assert.equal((await pendingReplay.json()).id, queued.id);

  // Advance lease/deadline timestamps in the isolated schema instead of sleeping for real-time expiry.
  await schemaAdmin.query('UPDATE prism_operations SET routing_lease_until = clock_timestamp() WHERE id = $1', [queued.id]);
  holdModeration = false;
  const second = await startWorker();
  assert.equal((await resultFor(workerKey, queued.links.result)).content, 'Recovered text');
  assert.equal(generationCalls, 1);
  const successfulReplay = await submit(workerKey, queuedKey);
  assert.equal(successfulReplay.status, 200);
  assert.equal((await successfulReplay.json()).id, queued.id);

  holdGeneration = true;
  const inFlightKey = randomUUID();
  const inFlight = await accept(workerKey, inFlightKey);
  await waitFor('the provider to accept the second request', async () => generationCalls === 2 ? true : undefined);
  assert.equal((await schemaAdmin.query('SELECT count(*)::int AS count FROM prism_provider_attempts WHERE operation_id = $1', [inFlight.id])).rows[0].count, 1);
  await killWorker(second);
  const third = await startWorker();
  const uncertainReplay = await submit(workerKey, inFlightKey);
  assert.equal(uncertainReplay.status, 202);
  assert.equal((await uncertainReplay.json()).id, inFlight.id);
  await schemaAdmin.query('UPDATE prism_operations SET deadline_at = clock_timestamp() WHERE id = $1', [inFlight.id]);
  const uncertain = await resultFor(workerKey, inFlight.links.result);
  assert.equal(uncertain.status, 'indeterminate');
  assert.equal(uncertain.error.code, 'provider_acceptance_unknown');
  assert.equal(uncertain.usage.estimated, true);
  assert.equal((await (await submit(workerKey, inFlightKey)).json()).id, inFlight.id);
  const { rows: attempts } = await schemaAdmin.query(`
    SELECT attempt_no, outcome FROM prism_provider_attempts WHERE operation_id = $1
  `, [inFlight.id]);
  assert.deepEqual(attempts, [{ attempt_no: 1, outcome: 'provider_acceptance_unknown' }]);
  assert.equal(generationCalls, 2);
  const usage = await (await request(workerKey, '/v1/usage')).json();
  assert.equal(usage.settled_operations, 2);
  assert.equal(usage.reserved_tokens, 0);

  await killWorker(third);
  const outageJob = await accept(outageKey, randomUUID(), fixture.model);
  databaseOnline = false;
  for (const socket of relaySockets) socket.destroy();
  await startWorker();
  assert.equal((await fetch(`${base}/ready`)).status, 503);
  const rejectedKey = randomUUID();
  const rejected = await submit(outageKey, rejectedKey, fixture.model);
  assert.equal(rejected.status, 503);
  assert.equal((await rejected.json()).error.retryable, true);
  databaseOnline = true;
  await waitFor('database readiness after reconnect', async () => (await fetch(`${base}/ready`)).ok ? true : undefined);
  assert.equal((await resultFor(outageKey, outageJob.links.result)).status, 'succeeded');
  const recovered = await accept(outageKey, rejectedKey, fixture.model);
  assert.equal((await resultFor(outageKey, recovered.links.result)).status, 'succeeded');
  assert.equal((await (await request(outageKey, '/v1/usage')).json()).accepted_operations, 2);
  assert.equal(generationCalls, 2);
});
