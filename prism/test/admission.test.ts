import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import type { DashboardSettings } from '../src/dashboard.js';
import { connect } from '../src/db.js';
import { requestProtection } from '../src/generation.js';
import { complexModel, fastModel } from '../src/models.js';
import { modelModerator, moderationModel } from '../src/moderation.js';
import { openRouterAdapter, openRouterStreamAdapter, openRouterUsageLookup } from '../src/openrouter.js';
import { expireRetainedData, processNext } from '../src/operations.js';
import { reconcileNextUsage } from '../src/reconciliation.js';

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
  const cliEnv = { ...process.env, DATABASE_URL: databaseUrl.href };
  const ctl = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', ...args], {
    env: cliEnv, encoding: 'utf8',
  }));
  const migrations = new URL('../migrations/', import.meta.url);
  await schemaAdmin.query('CREATE TABLE prism_migrations (version integer PRIMARY KEY)');
  for (const file of (await readdir(migrations)).filter((name) => /^00[1-8]_/.test(name)).sort()) {
    await schemaAdmin.query(await readFile(new URL(file, migrations), 'utf8'));
    await schemaAdmin.query('INSERT INTO prism_migrations VALUES ($1)', [Number(file.slice(0, 3))]);
  }
  const legacyTenant = ctl('create-tenant', 'Migration test').tenant_id;
  const legacyUser = ctl('create-principal', legacyTenant, 'Legacy reader', 'user').principal_id;
  const legacyKey = ctl('issue-key', legacyTenant, legacyUser, 'read').api_key;
  const legacyId = randomUUID();
  const legacyText = 'Existing answer 🙂\nsecond line';
  const legacyTerminal = {
    operation_id: legacyId, status: 'succeeded', model: { id: 'prism-fixture', provider: 'fixture' },
    finish_reason: 'stop', usage: { input_tokens: 4, output_tokens: 7, estimated: true }, error: null,
  };
  await schemaAdmin.query(`
    INSERT INTO prism_operations (id, tenant_id, principal_id, model, provider, reserved_tokens, input_tokens,
      accepted_at, deadline_at, dedup_expires_at, terminal_at, status, event_count)
    VALUES ($1, $2, $3, 'prism-fixture', 'fixture', 16, 4, now() - interval '10 minutes', now() - interval '9 minutes',
      now() + interval '7 days', now() - interval '9 minutes', 'succeeded', 2)
  `, [legacyId, legacyTenant, legacyUser]);
  await schemaAdmin.query('INSERT INTO prism_results VALUES ($1, $2, $3, NULL)', [legacyId, legacyText, 'stop']);
  await schemaAdmin.query('INSERT INTO prism_usage VALUES ($1, 4, 7, true)', [legacyId]);
  await schemaAdmin.query(`
    INSERT INTO prism_operation_events VALUES ($1, 1, 'delta', $2), ($1, 2, 'terminal', $3)
  `, [legacyId, { text: legacyText }, legacyTerminal]);

  const invalidMigration = spawnSync(process.execPath, ['--import', 'tsx', 'src/ctl.ts', 'migrate'], {
    env: { ...cliEnv, PRISM_DATA_KEY: 'invalid' }, encoding: 'utf8',
  });
  assert.equal(invalidMigration.status, 1);
  assert.match(invalidMigration.stderr, /64-character hex key/);
  assert.equal((await schemaAdmin.query('SELECT content FROM prism_results WHERE operation_id = $1', [legacyId])).rows[0].content, legacyText);
  assert.deepEqual(ctl('migrate'), { version: 14 });
  assert.deepEqual(ctl('migrate'), { version: 14 });
  await assert.rejects(schemaAdmin.query('SELECT content FROM prism_results'), { code: '42703' });
  await assert.rejects(schemaAdmin.query('SELECT payload FROM prism_operation_events'), { code: '42703' });
  const { rows: [storedLegacy] } = await schemaAdmin.query(`
    SELECT r.content_ciphertext, e.payload_ciphertext FROM prism_results r JOIN prism_operation_events e USING (operation_id)
    WHERE r.operation_id = $1 AND e.sequence = 1
  `, [legacyId]);
  assert.equal(protection.decryptResult(legacyId, storedLegacy.content_ciphertext), legacyText);
  assert.deepEqual(protection.decryptEvent(legacyId, 1, 'delta', storedLegacy.payload_ciphertext), { text: legacyText });
  assert.throws(() => protection.decryptResult(randomUUID(), storedLegacy.content_ciphertext));
  assert.throws(() => protection.decryptEvent(legacyId, 2, 'delta', storedLegacy.payload_ciphertext));
  assert.throws(() => protection.decryptEvent(legacyId, 1, 'terminal', storedLegacy.payload_ciphertext));
  if (appDatabase) {
    await assert.rejects(databasePools[0].query('UPDATE prism_api_keys SET revoked_at = NULL WHERE false'), { code: '42501' });
    await assert.rejects(databasePools[1].query('SELECT * FROM prism_key_events'), { code: '42501' });
    await assert.rejects(databasePools[1].query('SELECT fields FROM prism_telemetry'), { code: '42501' });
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

  const dashboardSubject = randomUUID();
  const dashboardToken = (aal: string, signature = 'verified') =>
    `test.${Buffer.from(JSON.stringify({ sub: dashboardSubject, aal })).toString('base64url')}.${signature}`;
  const standardSession = dashboardToken('aal1');
  const verifiedSession = dashboardToken('aal2');
  const removedFactorSession = dashboardToken('aal2', 'removed');
  const dashboardSettings: DashboardSettings = {
    localKeys: true,
    supabase: {
      url: 'https://example.supabase.co',
      publishableKey: 'sb_publishable_test',
      request: async (url, options) => {
        assert.equal(String(url), 'https://example.supabase.co/auth/v1/user');
        assert.equal(new Headers(options?.headers).get('apikey'), 'sb_publishable_test');
        const token = new Headers(options?.headers).get('Authorization')?.slice('Bearer '.length);
        if (token !== standardSession && token !== verifiedSession && token !== removedFactorSession) {
          return new Response(null, { status: 401 });
        }
        return Response.json({ id: dashboardSubject, factors: token === removedFactorSession ? [] : [{ status: 'verified' }] });
      },
    },
  };
  servers.push(...databasePools.map((pool) => createApp(pool, protection, false, dashboardSettings).listen(0, '127.0.0.1')));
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

  const dashboard = '/dashboard/api';
  assert.equal((await fetch(`${urls[0]}${dashboard}/overview`)).status, 401);
  assert.equal((await request(0, `${dashboard}/overview`, usageOnly.api_key)).status, 403);
  assert.equal((await request(0, `${dashboard}/overview`, 'test.invalid.token')).status, 401);
  assert.equal((await request(0, `${dashboard}/overview`, standardSession)).status, 403);
  assert.deepEqual(ctl('link-dashboard-user', dashboardSubject, tenant, principal), {
    subject: dashboardSubject, tenant_id: tenant, principal_id: principal,
  });
  const ownerOverview = await request(0, `${dashboard}/overview?status=succeeded&days=14`, standardSession);
  assert.equal(ownerOverview.status, 200);
  assert.equal(ownerOverview.headers.get('Cache-Control'), 'no-store');
  const ownerData = await ownerOverview.json();
  assert.equal(ownerData.profile.name, 'Evaluator');
  assert.equal(ownerData.activity.length, 14);
  assert.equal(ownerData.today.output_tokens, 8);
  assert.deepEqual(ownerData.operations.map(({ id }: { id: string }) => id), [first.id]);
  const localOverview = await (await request(0, `${dashboard}/overview`, rotated.api_key)).json();
  assert.deepEqual(localOverview.operations.map(({ id }: { id: string }) => id), [first.id]);
  assert.equal((await request(0, `${dashboard}/operations/${another.id}`, rotated.api_key)).status, 404);
  const ownDetail = await (await request(0, `${dashboard}/operations/${first.id}`, rotated.api_key)).json();
  assert.equal(ownDetail.status, 'succeeded');
  assert.equal(ownDetail.output_tokens, 8);
  assert.deepEqual(ownDetail.attempts, []);
  assert.ok(!('content' in ownDetail) && !('prompt' in ownDetail));
  const adminPath = `${dashboard}/admin/overview`;
  const healthPath = `${dashboard}/health`;
  async function adminError(token: string, code: string) {
    const response = await request(0, adminPath, token);
    assert.equal(response.status, code === 'unauthorized' ? 401 : 403);
    assert.equal((await response.json()).error.code, code);
  }
  await adminError(verifiedSession, 'tenant_admin_required');
  assert.equal((await request(0, healthPath, verifiedSession)).status, 403);
  assert.deepEqual(ctl('set-dashboard-role', tenant, principal, 'admin'), {
    tenant_id: tenant, principal_id: principal, role: 'admin',
  });
  await adminError(rotated.api_key, 'tenant_admin_required');
  await adminError(standardSession, 'mfa_required');
  const healthNeedsMfa = await request(0, healthPath, standardSession);
  assert.equal(healthNeedsMfa.status, 403);
  assert.equal((await healthNeedsMfa.json()).error.code, 'mfa_required');
  assert.equal((await request(0, healthPath, rotated.api_key)).status, 403);
  assert.equal((await request(0, `${healthPath}?hours=999`, verifiedSession)).status, 400);
  const fixtureHealth = await (await request(0, healthPath, verifiedSession)).json();
  assert.equal(fixtureHealth.routing.decisions, 0);
  assert.equal(fixtureHealth.routing.p95_ms, null);
  assert.equal(fixtureHealth.first_output.samples, 1);
  assert.equal(fixtureHealth.providers.find(({ provider }: { provider: string }) => provider === 'fixture').succeeded, 1);
  const inactive = fixtureHealth.providers.find(({ provider }: { provider: string }) => provider === 'openrouter');
  assert.equal(inactive.configured, false);
  assert.equal(inactive.samples, 0);
  assert.equal(inactive.last_sample_at, null);
  await adminError(removedFactorSession, 'mfa_required');
  await adminError(dashboardToken('aal2', 'unverified'), 'unauthorized');
  const dashboardProfile = await (await request(0, `${dashboard}/overview`, standardSession)).json();
  assert.equal(dashboardProfile.profile.dashboard_admin, true);
  assert.equal((await request(0, `${dashboard}/operations/${another.id}`, verifiedSession)).status, 404);

  await schemaAdmin.query(`
    INSERT INTO prism_telemetry (occurred_at, event, fields, tenant_id, principal_id)
    VALUES ('2025-01-01T00:00:00Z', 'api.limited', '{"code":"expired"}', $1, $2),
           (now() - interval '1 second', 'api.limited', '{"code":"rate_limit","retry_after":31}', $1, $2),
           (now(), 'api.limited', '{"code":"other_tenant"}', $3, $4)
  `, [tenant, principal, anotherTenant, outsider]);
  const adminResponse = await request(1, `${adminPath}?days=14&tenant_id=${anotherTenant}`, verifiedSession);
  assert.equal(adminResponse.status, 200);
  assert.equal(adminResponse.headers.get('Cache-Control'), 'no-store');
  const tenantDashboard = await adminResponse.json();
  assert.equal(tenantDashboard.usage.tenant, 'Evaluation');
  assert.equal(tenantDashboard.usage.requests, 2);
  assert.equal(tenantDashboard.usage.succeeded, 1);
  assert.equal(tenantDashboard.usage.output_tokens, 8);
  assert.deepEqual(tenantDashboard.principals.map(({ id, requests }: { id: string; requests: number }) => [id, requests]).sort(),
    [[principal, 1], [otherPrincipal, 1]].sort());
  assert.equal(tenantDashboard.rejection_count, 2);
  const concurrency = tenantDashboard.rejections.find(({ code }: { code: string }) => code === 'concurrency_limit');
  assert.equal(concurrency.name, 'Evaluator');
  assert.equal(concurrency.retry_at, null);
  const timed = tenantDashboard.rejections.find(({ code }: { code: string }) => code === 'rate_limit');
  assert.equal(Date.parse(timed.retry_at) - Date.parse(timed.occurred_at), 31_000);
  assert.equal((await request(0, `${adminPath}?days=60`, verifiedSession)).status, 400);

  assert.equal(ctl('set-dashboard-role', tenant, principal, 'member').role, 'member');
  await adminError(verifiedSession, 'tenant_admin_required');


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

  const liveServer = createApp(databasePools[0], protection, true, dashboardSettings).listen(0, '127.0.0.1');
  servers.push(liveServer);
  await once(liveServer, 'listening');
  const liveAddress = liveServer.address();
  assert.ok(liveAddress && typeof liveAddress !== 'string');
  urls.push(`http://127.0.0.1:${liveAddress.port}`);
  const liveKey = ctl('issue-key', anotherTenant, outsider, 'generate,read,usage').api_key;
  const liveRequest = { messages: [{ role: 'user', content: 'A synthetic prompt' }], model: 'openai/gpt-4.1-mini', max_output_tokens: 8 };
  function submitLive(replica: number, key: string, input = liveRequest, apiKey = liveKey) {
    return request(replica, '/v1/generations', apiKey, {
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
  assert.equal(expiredResult.status, 'indeterminate');
  assert.equal(expiredResult.error.code, 'provider_acceptance_unknown');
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

  const recoveryUser = ctl('create-principal', tenant, 'Recovery evaluator', 'user').principal_id;
  const recoveryKey = ctl('issue-key', tenant, recoveryUser, 'generate,read,cancel,usage').api_key;
  const recoveryIdempotencyKey = randomUUID();
  const recoverable = await (await submitLive(2, recoveryIdempotencyKey, liveRequest, recoveryKey)).json();
  let recoveryCalls = 0;
  const recoveryAdapter = openRouterAdapter('test-key', async () => {
    recoveryCalls++;
    if (recoveryCalls === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '2' } });
    const connection = t.mock.method(databasePools[0], 'connect', async () => {
      connection.mock.restore();
      throw Object.assign(new Error('Simulated connection lost during settlement'), { code: '08006' });
    });
    return Response.json({ id: 'gen-recovered', choices: [{ message: { content: 'Recovered' }, finish_reason: 'stop' }] });
  });
  assert.equal(await processNext(databasePools[0], protection, recoveryAdapter), true);
  const waiting = await request(2, recoverable.links.result, recoveryKey);
  assert.equal(waiting.status, 202);
  assert.equal(waiting.headers.get('retry-after'), '2');
  const waitingBody = await waiting.json();
  assert.equal(waitingBody.status, 'retry_wait');
  const replayed = await (await submitLive(2, recoveryIdempotencyKey, liveRequest, recoveryKey)).json();
  assert.equal(replayed.id, recoverable.id);
  assert.equal(replayed.next_attempt_at, waitingBody.next_attempt_at);
  assert.equal(await processNext(databasePools[1], protection, recoveryAdapter), false);
  await schemaAdmin.query('UPDATE prism_operations SET next_attempt_at = now() WHERE id = $1', [recoverable.id]);
  assert.equal(await processNext(databasePools[0], protection, recoveryAdapter), true);
  assert.equal((await (await request(2, recoverable.links.result, recoveryKey)).json()).content, 'Recovered');
  assert.equal(await processNext(databasePools[1], protection, recoveryAdapter), false);
  assert.equal(recoveryCalls, 2);
  const { rows: attempts } = await schemaAdmin.query(`
    SELECT outcome, provider_request_id FROM prism_provider_attempts WHERE operation_id = $1 ORDER BY attempt_no
  `, [recoverable.id]);
  assert.deepEqual(attempts, [
    { outcome: 'provider_rate_limited', provider_request_id: null },
    { outcome: 'succeeded', provider_request_id: 'gen-recovered' },
  ]);

  const timedOut = await (await submitLive(2, randomUUID(), liveRequest, recoveryKey)).json();
  let timedOutCalls = 0;
  const timedOutAdapter = openRouterAdapter('test-key', async () => {
    timedOutCalls++;
    throw new Error('Simulated timeout after the provider may have accepted');
  });
  assert.equal(await processNext(databasePools[0], protection, timedOutAdapter), true);
  assert.equal(await processNext(databasePools[1], protection, timedOutAdapter), false);
  const unknown = await (await request(2, timedOut.links.result, recoveryKey)).json();
  assert.equal(unknown.status, 'indeterminate');
  assert.equal(unknown.error.code, 'provider_acceptance_unknown');
  assert.equal(unknown.usage.estimated, true);
  assert.equal(timedOutCalls, 1);

  await setTimeout(1_050);
  const rateLimited = await (await submitLive(2, randomUUID(), liveRequest, recoveryKey)).json();
  const rateLimitAdapter = openRouterAdapter('test-key', async () => new Response(null, { status: 429 }));
  assert.equal(await processNext(databasePools[0], protection, rateLimitAdapter), true);
  await schemaAdmin.query('UPDATE prism_operations SET next_attempt_at = now() WHERE id = $1', [rateLimited.id]);
  assert.equal(await processNext(databasePools[1], protection, rateLimitAdapter), true);
  assert.equal(await processNext(databasePools[0], protection, rateLimitAdapter), false);
  const rejectedResult = await (await request(2, rateLimited.links.result, recoveryKey)).json();
  assert.equal(rejectedResult.status, 'failed');
  assert.equal(rejectedResult.error.code, 'provider_rate_limited');

  const recoverRouting = await (await generate(2, recoveryKey, randomUUID(), 'Debug an expired claim')).json();
  assert.equal(ctl('set-dashboard-role', tenant, principal, 'admin').role, 'admin');
  await schemaAdmin.query(`
    INSERT INTO prism_telemetry (occurred_at, event, operation_id, fields)
    VALUES (now() - interval '2 hours', 'routing.selected', $1,
      '{"cache":"rejected","routing_source":"model_limit_fallback","duration_ms":450}')
  `, [stale.operation_id]);
  const healthResponse = await request(2, `${healthPath}?hours=1&tenant_id=${anotherTenant}`, verifiedSession);
  assert.equal(healthResponse.status, 200);
  assert.equal(healthResponse.headers.get('Cache-Control'), 'no-store');
  const health = await healthResponse.json();
  assert.equal(health.window_hours, 1);
  assert.equal(health.routing.decisions, 6);
  assert.equal(health.routing.hits, 2);
  assert.equal(health.routing.misses, 3);
  assert.equal(health.routing.unavailable, 1);
  assert.equal(health.routing.rules, 1);
  assert.equal(health.routing.model_fallbacks, 0);
  assert.equal(health.routing.timed_samples, 6);
  assert.ok(health.routing.p95_ms >= 0);
  assert.equal(health.queue.waiting, 1);
  assert.equal(health.operations.provider_failures, 1);
  assert.equal(health.operations.gateway_failures, 1);
  assert.equal(health.operations.unknown_failures, 1);
  assert.equal(health.retries_scheduled, 2);
  const observedOpenRouter = health.providers.find(({ provider }: { provider: string }) => provider === 'openrouter');
  assert.equal(observedOpenRouter.configured, true);
  assert.equal(observedOpenRouter.succeeded, 7);
  assert.equal(observedOpenRouter.provider_failures, 3);
  assert.equal(observedOpenRouter.unknown_outcomes, 1);
  const dailyHealth = await (await request(2, healthPath, verifiedSession)).json();
  assert.equal(dailyHealth.routing.rejected, 1);
  assert.equal(dailyHealth.routing.model_fallbacks, 1);
  assert.ok(!JSON.stringify(health).includes('gen-recovered') && !JSON.stringify(health).includes('Debug a crash'));
  assert.equal(ctl('set-dashboard-role', tenant, principal, 'member').role, 'member');
  assert.equal((await request(2, healthPath, verifiedSession)).status, 403);

  let recoveryGenerations = 0;
  const recoveredRouteAdapter = openRouterAdapter('test-key', async () => {
    recoveryGenerations++;
    return Response.json({ choices: [{ message: { content: 'Recovered route' }, finish_reason: 'stop' }] });
  });
  assert.equal(await processNext(databasePools[0], protection, recoveredRouteAdapter, async () => {
    await schemaAdmin.query('UPDATE prism_operations SET routing_lease_until = now() WHERE id = $1', [recoverRouting.id]);
    await processNext(databasePools[1], protection, recoveredRouteAdapter, async () => {
      throw new Error('A replacement routing worker must skip auxiliary provider calls');
    });
    return undefined;
  }), true);
  const recoveredRoute = await (await request(2, recoverRouting.links.result, recoveryKey)).json();
  assert.equal(recoveredRoute.content, 'Recovered route');
  assert.equal(recoveredRoute.routing.source, 'rules');
  assert.equal(recoveryGenerations, 1);

  await setTimeout(1_050);
  const canceledLive = await (await submitLive(2, randomUUID(), liveRequest, recoveryKey)).json();
  const canceledAdapter = openRouterAdapter('test-key', async () => {
    const cancellation = await request(2, canceledLive.links.cancel, recoveryKey, { method: 'POST' });
    assert.equal((await cancellation.json()).status, 'canceled');
    return Response.json({ id: 'gen-after-cancellation', choices: [{ message: { content: 'Late result' }, finish_reason: 'stop' }] });
  });
  assert.equal(await processNext(databasePools[0], protection, canceledAdapter), true);
  const canceledResult = await (await request(2, canceledLive.links.result, recoveryKey)).json();
  assert.equal(canceledResult.status, 'canceled');
  assert.equal(canceledResult.content, '');
  const { rows: [canceledAttempt] } = await schemaAdmin.query(`
    SELECT outcome, provider_request_id FROM prism_provider_attempts WHERE operation_id = $1
  `, [canceledLive.id]);
  assert.deepEqual(canceledAttempt, { outcome: 'canceled_while_in_flight', provider_request_id: 'gen-after-cancellation' });

  const originalResult = await (await request(2, recoverable.links.result, recoveryKey)).json();
  assert.equal(originalResult.usage.estimated, true);
  const usageBefore = await (await request(2, '/v1/usage', recoveryKey)).json();
  const { rows: queuedLookups } = await schemaAdmin.query('SELECT operation_id FROM prism_usage_reconciliation ORDER BY lookup_after');
  assert.deepEqual(queuedLookups.map(({ operation_id }) => operation_id), [recoverable.id, canceledLive.id]);
  const metadata = (id: string, inputTokens: number, outputTokens: number) => Response.json({
    data: { id, native_tokens_prompt: inputTokens, native_tokens_completion: outputTokens },
  });
  const lookup = openRouterUsageLookup('test-key', async (resource, options) => {
    const url = new URL(String(resource));
    assert.equal(url.origin + url.pathname, 'https://openrouter.ai/api/v1/generation');
    assert.equal(options?.method ?? 'GET', 'GET');
    const id = url.searchParams.get('id');
    if (id === 'gen-after-cancellation') return metadata(id, 2, 0);
    assert.equal(id, 'gen-recovered');
    return new Response(null, { status: 404, headers: { 'Retry-After': '20' } });
  });
  assert.equal(await reconcileNextUsage(databasePools[0], lookup), true);
  assert.equal(await reconcileNextUsage(databasePools[1], lookup), true);
  assert.equal(await reconcileNextUsage(databasePools[0], lookup), false);
  const { rows: [scheduled] } = await schemaAdmin.query(`
    SELECT lookup_after > clock_timestamp() + interval '10 seconds' AS deferred FROM prism_usage_reconciliation WHERE operation_id = $1
  `, [recoverable.id]);
  assert.equal(scheduled.deferred, true);

  await schemaAdmin.query('UPDATE prism_usage_reconciliation SET lookup_after = now() WHERE operation_id = $1', [recoverable.id]);
  assert.equal(await reconcileNextUsage(databasePools[0], async (id) => {
    await schemaAdmin.query('UPDATE prism_usage_reconciliation SET lookup_after = now() WHERE operation_id = $1', [recoverable.id]);
    const replacement = openRouterUsageLookup('test-key', async () => metadata(id, 6, 1));
    assert.equal(await reconcileNextUsage(databasePools[1], replacement), true);
    return { status: 'confirmed', inputTokens: 99, outputTokens: 99 };
  }), true);
  assert.equal(await reconcileNextUsage(databasePools[0], lookup), false);
  const usageAfter = await (await request(2, '/v1/usage', recoveryKey)).json();
  assert.equal(usageAfter.input_tokens, usageBefore.input_tokens - originalResult.usage.input_tokens - canceledResult.usage.input_tokens + 8);
  assert.equal(usageAfter.output_tokens, usageBefore.output_tokens - originalResult.usage.output_tokens - canceledResult.usage.output_tokens + 1);
  assert.deepEqual(await (await request(2, recoverable.links.result, recoveryKey)).json(), originalResult);
  assert.deepEqual(await (await request(2, canceledLive.links.result, recoveryKey)).json(), canceledResult);

  function readFrames(body: string) {
    return body.split('\n\n').filter((frame) => frame.includes('event: ')).map((frame) => {
      const lines = frame.split('\n');
      return {
        id: Number(lines.find((line) => line.startsWith('id: '))?.slice(4)),
        kind: lines.find((line) => line.startsWith('event: '))?.slice(7),
        payload: JSON.parse(lines.find((line) => line.startsWith('data: '))!.slice(6)),
      };
    });
  }

  const legacyPath = `/v1/operations/${legacyId.toUpperCase()}`;
  assert.deepEqual(await (await request(0, `${legacyPath}/result`, legacyKey)).json(), { ...legacyTerminal, content: legacyText });
  assert.deepEqual(readFrames(await (await request(0, `${legacyPath}/events`, legacyKey)).text()), [
    { id: 1, kind: 'delta', payload: { text: legacyText } },
    { id: 2, kind: 'terminal', payload: legacyTerminal },
  ]);
  assert.deepEqual(readFrames(await (await request(0, `${legacyPath}/events`, legacyKey, {
    headers: { 'Last-Event-ID': '1' },
  })).text()), [{ id: 2, kind: 'terminal', payload: legacyTerminal }]);

  const fixtureEvents = await request(0, first.links.events, rotated.api_key);
  assert.equal(fixtureEvents.status, 410); // The earlier retention test aged this operation by 25 hours.
  const fixtureStreamUser = ctl('create-principal', tenant, 'Stream evaluator', 'user').principal_id;
  const { api_key: streamKey, key_id: streamKeyId } = ctl('issue-key', tenant, fixtureStreamUser, 'generate,read,cancel');
  const fixtureOperation = await (await generate(0, streamKey, randomUUID())).json();
  assert.equal(await processNext(databasePools[0], protection), true);
  assert.equal((await fetch(`${urls[0]}${fixtureOperation.links.events}`)).status, 401);
  assert.equal((await request(0, fixtureOperation.links.events, otherKey.api_key)).status, 404);
  assert.equal((await request(0, fixtureOperation.links.events, streamKey, { headers: { 'Last-Event-ID': '999' } })).status, 400);
  const fixtureReplay = await request(0, fixtureOperation.links.events, streamKey);
  assert.equal(fixtureReplay.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const allFrames = readFrames(await fixtureReplay.text());
  const fixtureResult = await (await request(0, fixtureOperation.links.result, streamKey)).json();
  const { content: fixtureContent, ...fixtureTerminal } = fixtureResult;
  assert.deepEqual(allFrames, [
    { id: 1, kind: 'delta', payload: { text: fixtureContent } },
    { id: 2, kind: 'terminal', payload: fixtureTerminal },
  ]);
  assert.deepEqual(readFrames(await (await request(0, fixtureOperation.links.events, streamKey, {
    headers: { 'Last-Event-ID': '1' },
  })).text()), [allFrames[1]]);
  assert.equal((await request(0, fixtureOperation.links.events, streamKey, { headers: { 'Last-Event-ID': '2' } })).status, 204);
  await schemaAdmin.query("UPDATE prism_operations SET terminal_at = now() - interval '2 hours' WHERE id = $1", [fixtureOperation.id]);
  await expireRetainedData(databasePools[1]);
  assert.equal((await request(0, fixtureOperation.links.events, streamKey)).status, 410);
  assert.deepEqual(await (await request(0, fixtureOperation.links.result, streamKey)).json(), fixtureResult);

  const queuedStream = await (await submitLive(2, randomUUID(), liveRequest, streamKey)).json();
  const encoder = new TextEncoder();
  const frame = (data: object) => encoder.encode(`data: ${JSON.stringify(data)}\r\n\r\n`);
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let streamCalls = 0;
  const streamingAdapter = openRouterStreamAdapter('test-key', async (_resource, options) => {
    streamCalls++;
    assert.equal(JSON.parse(String(options?.body)).stream, true);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        const chunk = frame({ id: 'gen-stream', choices: [{ delta: { content: 'A🙂' } }] });
        const split = chunk.indexOf(240) + 2;
        upstream.enqueue(chunk.subarray(0, split));
        upstream.enqueue(chunk.subarray(split));
      },
    }));
  });
  const running = processNext(databasePools[0], protection, adapter, undefined, streamingAdapter);
  const active = await request(2, queuedStream.links.events, streamKey, { signal: AbortSignal.timeout(5_000) });
  const reader = active.body!.getReader();
  const decoder = new TextDecoder();
  let observed = '';
  while (!readFrames(observed.slice(0, observed.lastIndexOf('\n\n') + 2)).length) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    observed += decoder.decode(chunk.value, { stream: true });
  }
  assert.deepEqual(readFrames(observed), [{ id: 1, kind: 'delta', payload: { text: 'A🙂' } }]);
  await reader.cancel();
  assert.equal((await request(2, queuedStream.links.result, streamKey)).status, 202);
  assert.equal(await processNext(databasePools[1], protection, adapter, undefined, streamingAdapter), false);
  const resumed = await request(2, queuedStream.links.events, streamKey, { headers: { 'Last-Event-ID': '1' } });
  upstream.enqueue(frame({ choices: [{ delta: { content: 'B' }, finish_reason: 'stop' }] }));
  upstream.enqueue(frame({ choices: [], usage: { prompt_tokens: 6, completion_tokens: 3 } }));
  upstream.enqueue(encoder.encode('data: [DONE]\n\n'));
  upstream.close();
  await running;
  const resumedFrames = readFrames(await resumed.text());
  const { content: streamedContent, ...streamTerminal } = await (await request(2, queuedStream.links.result, streamKey)).json();
  assert.equal(streamedContent, 'A🙂B');
  assert.deepEqual(resumedFrames, [
    { id: 2, kind: 'delta', payload: { text: 'B' } },
    { id: 3, kind: 'terminal', payload: streamTerminal },
  ]);
  assert.equal(streamCalls, 1);

  await setTimeout(1_050);
  const interruptedStream = await (await submitLive(2, randomUUID(), liveRequest, streamKey)).json();
  const blockedAdapter = openRouterStreamAdapter('test-key', async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frame({ id: 'gen-blocked', choices: [{ delta: { content: 'Partial' } }] }));
      controller.enqueue(frame({ choices: [{ delta: { content: 'Blocked by provider' }, finish_reason: 'content_filter' }] }));
      controller.close();
    },
  })));
  assert.equal(await processNext(databasePools[0], protection, adapter, undefined, blockedAdapter), true);
  const blockedResult = await (await request(2, interruptedStream.links.result, streamKey)).json();
  assert.equal(blockedResult.content, 'Partial');
  assert.equal(blockedResult.error.code, 'policy_blocked');
  const blockedFrames = readFrames(await (await request(2, interruptedStream.links.events, streamKey)).text());
  assert.equal(blockedFrames[0].payload.text, 'Partial');
  assert.equal(blockedFrames[1].payload.error.code, 'policy_blocked');

  const cancelStream = await (await submitLive(2, randomUUID(), liveRequest, streamKey)).json();
  let wasAborted = false;
  assert.equal(await processNext(databasePools[0], protection, adapter, undefined, async (_input, _timeout, signal, emit) => {
    assert.equal(await emit('Before cancellation', 'gen-cancel-stream'), true);
    const canceled = await request(2, cancelStream.links.cancel, streamKey, { method: 'POST' });
    assert.equal((await canceled.json()).status, 'canceled');
    await once(signal, 'abort', { signal: AbortSignal.timeout(2_000) });
    wasAborted = true;
    return { error_code: 'provider_stream_interrupted', possiblyBillable: true };
  }), true);
  assert.equal(wasAborted, true);
  const canceledFrames = readFrames(await (await request(2, cancelStream.links.events, streamKey)).text());
  assert.equal(canceledFrames[0].payload.text, 'Before cancellation');
  assert.equal(canceledFrames[1].payload.status, 'canceled');

  await setTimeout(1_050);
  const revocation = await (await generate(0, streamKey, randomUUID())).json();
  const revokedStream = await request(0, revocation.links.events, streamKey, { signal: AbortSignal.timeout(8_000) });
  assert.equal(revokedStream.status, 200);
  assert.equal(ctl('revoke-key', streamKeyId).revoked, true);
  const [connectionError] = readFrames(await revokedStream.text());
  assert.equal(connectionError.kind, 'connection_error');
  assert.equal(connectionError.payload.error.code, 'unauthorized');
  assert.equal(await processNext(databasePools[0], protection), true);

  const verdicts = ['unsafe\nS1, S2', 'safe', 'I think it is safe'];
  const testModerator = modelModerator(openRouterAdapter('test-key', async (_url, options) => {
    assert.equal(JSON.parse(String(options?.body)).model, moderationModel);
    return Response.json({ choices: [{ message: { content: verdicts.shift() }, finish_reason: 'stop' }] });
  }));
  const synthetic = [{ role: 'user' as const, content: 'Synthetic moderation fixture' }];
  assert.equal(await testModerator(synthetic, 1_000), 'block');
  assert.equal(await testModerator(synthetic, 1_000), 'allow');
  assert.equal(await testModerator(synthetic, 1_000), 'unavailable');

  const guardUser = ctl('create-principal', anotherTenant, 'Moderation evaluator', 'user').principal_id;
  const guardKey = ctl('issue-key', anotherTenant, guardUser, 'generate,read').api_key;
  const blockedInput = await (await generate(2, guardKey, randomUUID(), 'Synthetic blocked input')).json();
  let dispatched = 0;
  const unexpectedGeneration = async () => {
    dispatched++;
    throw new Error('A denied request must not reach generation');
  };
  const unexpectedEmbedding = async () => {
    dispatched++;
    throw new Error('A denied request must not reach embedding');
  };
  assert.equal(await processNext(databasePools[0], protection, unexpectedGeneration, unexpectedEmbedding, undefined, async () => 'block'), true);
  const denied = await (await request(2, blockedInput.links.result, guardKey)).json();
  assert.equal(denied.error.code, 'policy_blocked');
  assert.deepEqual(denied.usage, { input_tokens: 0, output_tokens: 0, estimated: false });
  assert.deepEqual(readFrames(await (await request(2, blockedInput.links.events, guardKey)).text()).map(({ kind }) => kind), ['terminal']);
  const unavailable = await (await submitLive(2, randomUUID(), liveRequest, guardKey)).json();
  assert.equal(await processNext(databasePools[0], protection, unexpectedGeneration, undefined, undefined, async () => 'unavailable'), true);
  assert.equal((await (await request(2, unavailable.links.result, guardKey)).json()).error.code, 'moderation_unavailable');
  assert.equal(dispatched, 0);

  assert.deepEqual(ctl('set-moderation-policy', anotherTenant, 'strict'), { tenant_id: anotherTenant, moderation_policy: 'strict', changed: true });
  assert.equal(ctl('set-moderation-policy', anotherTenant, 'strict').changed, false);
  const { rows: audit } = await schemaAdmin.query('SELECT previous_policy, policy FROM prism_moderation_policy_events WHERE tenant_id = $1', [anotherTenant]);
  assert.deepEqual(audit, [{ previous_policy: 'standard', policy: 'strict' }]);
  if (appDatabase) {
    await assert.rejects(databasePools[0].query('UPDATE prism_tenants SET moderation_policy = moderation_policy WHERE false'), { code: '42501' });
  }

  await setTimeout(1_050);
  const sensitive = await (await generate(2, guardKey, randomUUID(), 'Synthetic address: person@example.test')).json();
  let inspected = 0;
  assert.equal(await processNext(databasePools[0], protection, unexpectedGeneration, undefined, undefined, async () => {
    inspected++;
    return 'allow';
  }), true);
  assert.equal(inspected, 0);
  assert.equal((await (await request(2, sensitive.links.result, guardKey)).json()).error.code, 'policy_blocked');

  const guardedStream = await (await submitLive(2, randomUUID(), liveRequest, guardKey)).json();
  const safeText = 'A'.repeat(768);
  const heldText = 'A'.repeat(128);
  const rejectedText = 'Synthetic rejected output';
  const guardedAdapter = async (_input, _timeout, _signal, emit) => {
    assert.equal(inspected, 1); // Input approval occurred before provider dispatch.
    assert.equal(await emit(safeText + heldText, 'gen-moderated'), true);
    assert.equal(await emit(rejectedText, 'gen-moderated'), true);
    return { content: safeText + heldText + rejectedText, finish_reason: 'stop' as const, providerRequestId: 'gen-moderated' };
  };
  assert.equal(await processNext(databasePools[0], protection, unexpectedGeneration, undefined, guardedAdapter, async (messages) => {
    inspected++;
    const last = messages.at(-1)!;
    if (last.role === 'user') return 'allow';
    const { rows: [visible] } = await schemaAdmin.query('SELECT event_count FROM prism_operations WHERE id = $1', [guardedStream.id]);
    if (last.content.endsWith(rejectedText)) {
      assert.equal(visible.event_count, 2);
      return 'block';
    }
    assert.equal(visible.event_count, 0);
    return 'allow';
  }), true);
  assert.equal(inspected, 3);
  assert.equal(dispatched, 0);
  const guardedResult = await (await request(2, guardedStream.links.result, guardKey)).json();
  assert.equal(guardedResult.content, safeText);
  assert.equal(guardedResult.error.code, 'policy_blocked');
  const guardedFrames = readFrames(await (await request(2, guardedStream.links.events, guardKey)).text());
  assert.equal(guardedFrames.filter(({ kind }) => kind === 'delta').map(({ payload }) => payload.text).join(''), safeText);
  assert.equal(guardedFrames.at(-1).payload.error.code, 'policy_blocked');

  await setTimeout(1_050);
  const disconnected = await (await submitLive(2, randomUUID(), liveRequest, guardKey)).json();
  const brokenPersistence = openRouterStreamAdapter('test-key', async () => {
    const connection = t.mock.method(databasePools[0], 'connect', async () => {
      connection.mock.restore();
      throw Object.assign(new Error('Simulated database disconnect while publishing a delta'), { code: '08006' });
    });
    return new Response(frame({ id: 'gen-gateway-interruption', choices: [{ delta: { content: 'Synthetic unsaved delta' } }] }));
  });
  assert.equal(await processNext(databasePools[0], protection, adapter, undefined, brokenPersistence), true);
  const disconnectedResult = await (await request(2, disconnected.links.result, guardKey)).json();
  assert.equal(disconnectedResult.error.code, 'gateway_stream_interrupted');
  assert.equal(disconnectedResult.content, '');

  const metrics = ctl('metrics', '24');
  assert.equal(metrics.window_hours, 24);
  assert.equal(metrics.queue.pending, 0);
  assert.ok(metrics.queue.samples > 0 && metrics.queue.p95_wait_ms >= 0);
  assert.ok(metrics.routing.hits >= 2 && metrics.routing.misses > 0 && metrics.routing.p95_latency_ms >= 0);
  assert.ok(metrics.routing.unavailable > 0 && metrics.routing.bypasses > 0);
  assert.ok(metrics.provider_attempts.some(({ outcome }) => outcome === 'provider_rate_limited'));
  assert.ok(metrics.quota_rejections.concurrency_limit > 0);
  assert.ok(metrics.retries_scheduled > 0 && metrics.stream_reconnects > 0 && metrics.first_output_p95_ms >= 0);
  assert.ok(metrics.operation_failures.moderation > 0 && metrics.operation_failures.unknown > 0);
  assert.ok(metrics.operation_failures.gateway > 0);
  assert.ok(metrics.usage.input_tokens > 0 && metrics.usage.output_tokens > 0);

  const { rows: timeline } = await schemaAdmin.query(`
    SELECT event, request_id FROM prism_telemetry WHERE operation_id = $1 ORDER BY occurred_at
  `, [first.id]);
  const accepted = timeline.find(({ event }) => event === 'operation.accepted');
  assert.ok(duplicateResponses.some((response) => response.headers.get('x-request-id') === accepted?.request_id));
  assert.ok(timeline.some(({ event }) => event === 'operation.finished'));
  const { rows: [redaction] } = await schemaAdmin.query(`
    SELECT count(*)::int AS leaked FROM prism_telemetry
    WHERE strpos(fields::text, $1) > 0 OR strpos(fields::text, $2) > 0 OR strpos(fields::text, $3) > 0
  `, ['A synthetic prompt', rejectedText, rotated.api_key]);
  assert.equal(redaction.leaked, 0);
});
