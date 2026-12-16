import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { connect } from '../src/db.js';
import { requestProtection } from '../src/generation.js';
import { complexModel, fastModel } from '../src/models.js';
import { openRouterAdapter } from '../src/openrouter.js';
import { expireRetainedData, processNext } from '../src/operations.js';

test('M1 local gateway shares admission and key state across replicas', async (t) => {
  const testDatabase = process.env.PRISM_TEST_DATABASE_URL;
  assert.ok(testDatabase, 'Set PRISM_TEST_DATABASE_URL to a PostgreSQL database that allows creating schemas.');

  const schema = `prism_test_${randomBytes(8).toString('hex')}`;
  const adminPasswordFile = process.env.DATABASE_PASSWORD_FILE;
  const appDatabase = process.env.PRISM_TEST_APP_DATABASE_URL;
  const admin = connect({ url: testDatabase, passwordFile: adminPasswordFile });
  const databaseUrl = new URL(testDatabase);
  databaseUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const schemaAdmin = connect({ url: databaseUrl.href, passwordFile: adminPasswordFile });
  const appUrl = new URL(appDatabase ?? testDatabase);
  appUrl.searchParams.set('options', `-csearch_path=${schema}`);
  const appConfig = {
    url: appUrl.href,
    passwordFile: appDatabase ? process.env.PRISM_TEST_APP_DATABASE_PASSWORD_FILE : adminPasswordFile,
  };
  const databasePools = [connect(appConfig), connect(appConfig)];
  const servers: ReturnType<ReturnType<typeof createApp>['listen']>[] = [];
  let schemaCreated = false;
  t.after(async () => {
    try {
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      await Promise.all([...databasePools, schemaAdmin].map((pool) => pool.end()));
      if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  schemaCreated = true;

  delete process.env.PRISM_DATA_KEY_FILE;
  process.env.PRISM_DATA_KEY = randomBytes(32).toString('hex');
  const protection = requestProtection();
  const ctl = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', ...args], {
    env: { ...process.env, DATABASE_URL: databaseUrl.href }, encoding: 'utf8',
  }));
  assert.deepEqual(ctl('migrate'), { version: 4 });
  assert.deepEqual(ctl('migrate'), { version: 4 });
  if (appDatabase) {
    await assert.rejects(databasePools[0].query('UPDATE prism_api_keys SET revoked_at = NULL WHERE false'), { code: '42501' });
    await assert.rejects(databasePools[1].query('SELECT * FROM prism_key_events'), { code: '42501' });
  }

  const { tenant_id: tenant } = ctl('create-tenant', 'Evaluation');
  const { tenant_id: anotherTenant } = ctl('create-tenant', 'Separate evaluation');
  const principal = ctl('create-principal', tenant, 'Evaluator', 'user').principal_id;
  const otherPrincipal = ctl('create-principal', tenant, 'Automation', 'service_account').principal_id;
  const outsider = ctl('create-principal', anotherTenant, 'Evaluator', 'user').principal_id;
  const original = ctl('issue-key', tenant, principal, 'generate,read,cancel,usage');
  const rotated = ctl('rotate-key', original.key_id);
  const usageOnly = ctl('issue-key', tenant, principal, 'usage');
  const otherKey = ctl('issue-key', tenant, otherPrincipal, 'generate,read,cancel,usage');
  const outsiderKey = ctl('issue-key', anotherTenant, outsider, 'read,usage');

  servers.push(...databasePools.map((pool) => createApp(pool, protection).listen(0, '127.0.0.1')));
  await Promise.all(servers.map((server) => once(server, 'listening')));
  const urls = servers.map((server) => {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    return `http://127.0.0.1:${address.port}`;
  });

  function request(replica: number, path: string, apiKey: string, options: RequestInit = {}) {
    return fetch(`${urls[replica]}${path}`, { ...options, headers: { Authorization: `Bearer ${apiKey}`, ...options.headers } });
  }
  function generate(replica: number, apiKey: string, key: string, content = 'A synthetic prompt') {
    return request(replica, '/v1/generations', apiKey, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ messages: [{ role: 'user', content }], max_output_tokens: 8 }),
    });
  }

  const idempotencyKey = randomUUID();
  assert.equal((await generate(0, usageOnly.api_key, randomUUID())).status, 403);
  assert.equal((await generate(0, original.api_key, randomUUID(), '')).status, 400);
  assert.equal((await generate(1, rotated.api_key, randomUUID(), 'a'.repeat(65_536))).status, 413);
  const duplicateResponses = await Promise.all([generate(0, original.api_key, idempotencyKey), generate(1, rotated.api_key, idempotencyKey)]);
  assert.deepEqual(duplicateResponses.map(({ status }) => status), [202, 202]);
  const [first, replay] = await Promise.all(duplicateResponses.map((response) => response.json()));
  assert.equal(first.id, replay.id);
  assert.equal(duplicateResponses[0].headers.get('location'), first.links.self);

  const pending = await request(1, first.links.result, original.api_key);
  assert.equal(pending.status, 202);
  const conflict = await generate(0, rotated.api_key, idempotencyKey, 'Changed content');
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, 'idempotency_conflict');
  const limited = await generate(1, rotated.api_key, randomUUID());
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, 'concurrency_limit');
  assert.equal((await request(0, first.links.self, otherKey.api_key)).status, 404);
  assert.equal((await request(1, first.links.result, outsiderKey.api_key)).status, 404);
  assert.equal((await (await request(1, '/v1/usage', outsiderKey.api_key)).json()).accepted_operations, 0);

  const anotherOperation = await generate(1, otherKey.api_key, idempotencyKey);
  assert.equal(anotherOperation.status, 202);
  const another = await anotherOperation.json();
  assert.notEqual(another.id, first.id);
  assert.equal((await request(1, another.links.cancel, otherKey.api_key, { method: 'POST' })).status, 200);
  const canceled = await (await request(0, another.links.result, otherKey.api_key)).json();
  assert.equal(canceled.status, 'canceled');
  assert.deepEqual(canceled.usage, { input_tokens: 0, output_tokens: 0, estimated: false });
  assert.equal((await request(1, another.links.cancel, otherKey.api_key, { method: 'POST' })).status, 200);

  assert.equal(ctl('revoke-key', original.key_id).revoked, true);
  assert.equal(ctl('revoke-key', original.key_id).revoked, false);
  assert.equal((await request(0, first.links.result, original.api_key)).status, 401);
  assert.equal((await request(1, first.links.self, rotated.api_key)).status, 200);
  const reserved = await (await request(1, '/v1/usage', usageOnly.api_key)).json();
  assert.ok(reserved.reserved_tokens > 0);
  assert.equal(reserved.accepted_operations, 1);

  const workers = await Promise.all(databasePools.map((pool) => processNext(pool, protection)));
  assert.equal(workers.filter(Boolean).length, 1);
  const result = await (await request(0, first.links.result, rotated.api_key)).json();
  assert.equal(result.status, 'succeeded');
  assert.equal(result.content, 'Prism fi');
  assert.equal(result.finish_reason, 'length');
  assert.equal((await generate(1, rotated.api_key, idempotencyKey)).status, 200);
  const settled = await (await request(1, '/v1/usage', usageOnly.api_key)).json();
  assert.equal(settled.accepted_operations, 1);
  assert.equal(settled.settled_operations, 1);
  assert.equal(settled.reserved_tokens, 0);
  assert.equal(settled.output_tokens, 8);

  const racers = await Promise.all(databasePools.map((_, replica) => generate(replica, rotated.api_key, randomUUID())));
  assert.deepEqual(racers.map(({ status }) => status).sort(), [202, 429]);
  const second = racers.find(({ status }) => status === 202)!;
  const secondBody = await second.json();
  await schemaAdmin.query('UPDATE prism_operations SET deadline_at = now() WHERE id = $1', [secondBody.id]);
  assert.equal(await processNext(databasePools[1], protection), true);
  const failure = await (await request(0, secondBody.links.result, rotated.api_key)).json();
  assert.equal(failure.error.code, 'deadline_exceeded');

  await schemaAdmin.query("UPDATE prism_operations SET terminal_at = now() - interval '25 hours' WHERE id = $1", [first.id]);
  await expireRetainedData(databasePools[1]);
  assert.equal((await request(0, first.links.result, rotated.api_key)).status, 410);
  assert.equal((await generate(1, rotated.api_key, idempotencyKey)).status, 410);
  const { rows } = await schemaAdmin.query('SELECT action FROM prism_key_events WHERE key_id IN ($1, $2) ORDER BY id', [original.key_id, rotated.key_id]);
  assert.deepEqual(rows.map(({ action }) => action), ['issued', 'rotated', 'revoked']);

  const liveServer = createApp(databasePools[0], protection, true).listen(0, '127.0.0.1');
  servers.push(liveServer);
  await once(liveServer, 'listening');
  const liveAddress = liveServer.address();
  assert.ok(liveAddress && typeof liveAddress !== 'string');
  urls.push(`http://127.0.0.1:${liveAddress.port}`);
  const liveKey = ctl('issue-key', anotherTenant, outsider, 'generate,read,usage').api_key;
  const liveRequest = { messages: [{ role: 'user', content: 'A synthetic prompt' }], model: 'openai/gpt-4.1-mini', max_output_tokens: 8 };
  function submitLive(replica: number, key: string, input = liveRequest) {
    return request(replica, '/v1/generations', liveKey, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify(input),
    });
  }

  assert.equal((await submitLive(0, randomUUID())).status, 422);
  const liveRequestKey = randomUUID();
  const queued = await submitLive(2, liveRequestKey);
  assert.equal(queued.status, 202);
  const queuedLive = await queued.json();
  let calls = 0;
  const adapter = openRouterAdapter('test-key', async (url, options) => {
    calls++;
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    const requestBody = JSON.parse(String(options?.body));
    assert.equal(requestBody.model, liveRequest.model);
    assert.deepEqual(requestBody.messages, liveRequest.messages);
    assert.equal(requestBody.max_tokens, 8);
    assert.equal(await processNext(databasePools[1], protection, adapter), false);
    return Response.json({ choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 1 } });
  });
  assert.equal(await processNext(databasePools[0], protection, adapter), true);
  const liveResult = await (await request(2, queuedLive.links.result, liveKey)).json();
  assert.equal(liveResult.content, 'Hello');
  assert.deepEqual(liveResult.model, { id: liveRequest.model, provider: 'openrouter' });
  assert.deepEqual(liveResult.usage, { input_tokens: 6, output_tokens: 1, estimated: false });
  assert.equal((await (await submitLive(2, liveRequestKey)).json()).id, queuedLive.id);
  assert.equal(await processNext(databasePools[1], protection, adapter), false);
  assert.equal(calls, 1);

  const expired = await (await generate(2, liveKey, randomUUID())).json();
  const { rows: [defaultRoute] } = await schemaAdmin.query('SELECT model FROM prism_operations WHERE id = $1', [expired.id]);
  assert.equal(defaultRoute.model, 'google/gemini-2.5-flash-lite');
  await schemaAdmin.query('UPDATE prism_operations SET provider_started_at = now(), deadline_at = now() WHERE id = $1', [expired.id]);
  assert.equal(await processNext(databasePools[0], protection, adapter), true);
  const expiredResult = await (await request(2, expired.links.result, liveKey)).json();
  assert.equal(expiredResult.error.code, 'provider_outcome_unknown');
  assert.deepEqual(expiredResult.usage, { input_tokens: 30, output_tokens: 8, estimated: true });
  assert.equal(calls, 1);

  const routingUser = ctl('create-principal', tenant, 'Routing evaluator', 'user').principal_id;
  const routingKey = ctl('issue-key', tenant, routingUser, 'generate,read').api_key;
  let embeddings = 0;
  let classifications = 0;
  let generations = 0;
  const embed = async (prompt: string) => {
    embeddings++;
    if (prompt === 'Say hello') return;
    return prompt.startsWith('Debug') ? [1, 0] : [0.97, 0.03];
  };
  const routeAdapter = openRouterAdapter('test-key', async (_url, options) => {
    const input = JSON.parse(String(options?.body));
    const isClassification = input.messages[0].role === 'system';
    if (isClassification) {
      classifications++;
      assert.equal(await processNext(databasePools[1], protection, routeAdapter, embed), false);
    } else {
      generations++;
    }
    return Response.json({ choices: [{ message: { content: isClassification ? 'COMPLEX' : 'Generated' }, finish_reason: 'stop' }] });
  });

  async function runRouted(prompt: string, apiKey = routingKey) {
    const accepted = await generate(2, apiKey, randomUUID(), prompt);
    assert.equal(accepted.status, 202);
    const operation = await accepted.json();
    assert.equal(await processNext(databasePools[0], protection, routeAdapter, embed), true);
    return (await request(2, operation.links.result, apiKey)).json();
  }

  for (const [prompt, source] of [
    ['Debug a crash in a queue worker', 'classifier'],
    ['Investigate why a queue worker crashes', 'semantic_cache'],
    ['Debug a crash in a queue worker', 'exact_cache'],
  ]) {
    const routed = await runRouted(prompt);
    assert.equal(routed.model.id, complexModel);
    assert.equal(routed.routing.source, source);
    if (source === 'semantic_cache') await setTimeout(1_050);
  }
  const fallback = await runRouted('Say hello');
  assert.equal(fallback.model.id, fastModel);
  assert.equal(fallback.routing.source, 'rules');
  const otherOwner = await runRouted('Debug a crash in a queue worker', otherKey.api_key);
  assert.equal(otherOwner.routing.source, 'classifier');
  await setTimeout(1_050);
  await schemaAdmin.query('UPDATE prism_routing_cache SET expires_at = now() WHERE principal_id = $1', [routingUser]);
  const stale = await runRouted('Debug a crash in a queue worker');
  assert.equal(stale.routing.source, 'classifier');
  assert.deepEqual({ embeddings, classifications, generations }, { embeddings: 5, classifications: 3, generations: 6 });
});
